import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  type AssertionVerifier,
  type AuthMethod,
  generateToken,
  hasSecondFactor,
  hashToken,
} from '@edusaas/identity';
import { forbidden, notFound, unauthorized } from '../common/errors';
import type { SessionInfo } from '../common/request-context';
import { API_ENV, type ApiEnv } from '../env';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { recordSecurityEvent } from './security-events';

export const ASSERTION_VERIFIER = Symbol('ASSERTION_VERIFIER');
/** Per region, because local ports share one cookie jar (ADR 0004). */
export const sessionCookieName = (region: string) => `eds_session_${region}`;

const TOUCH_AFTER_MS = 5 * 60 * 1000;

@Injectable()
export class SessionsService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(ASSERTION_VERIFIER) private readonly verifier: AssertionVerifier,
  ) {}

  /** Exchanges an edge assertion for a regional session (D4). Each assertion works once. */
  async createFromAssertion(
    assertion: string,
    meta: { ip: string | null; userAgent: string | null },
  ) {
    let claims;
    try {
      claims = await this.verifier.verify(assertion);
    } catch {
      throw unauthorized('The sign-in link has expired. Sign in again.');
    }
    const fresh = await this.authDb
      .insertInto('identity.used_assertion')
      .values({ jti: claims.jti, expires_at: new Date(Date.now() + 5 * 60 * 1000) })
      .onConflict((oc) => oc.column('jti').doNothing())
      .executeTakeFirst();
    if (Number(fresh.numInsertedOrUpdatedRows ?? 0) === 0)
      throw unauthorized('This sign-in was already used');

    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'display_name', 'status', 'is_home_region'])
      .where('person_id', '=', claims.personId)
      .executeTakeFirst();
    if (!user) throw forbidden('You have no account in this region');
    if (user.status !== 'active') throw forbidden('This account is not active');

    const token = generateToken();
    const mfa = hasSecondFactor(claims.amr);
    const session = await this.authDb
      .insertInto('identity.session')
      .values({
        user_id: user.id,
        token_hash: hashToken(token),
        amr: claims.amr,
        mfa_verified_at: mfa ? new Date() : null,
        user_agent: meta.userAgent?.slice(0, 500) ?? null,
        ip: meta.ip,
        expires_at: new Date(Date.now() + this.env.SESSION_TTL_DAYS * 86_400_000),
      })
      .returning(['id', 'expires_at'])
      .executeTakeFirstOrThrow();
    await recordSecurityEvent(this.authDb, {
      userId: user.id,
      event: 'session.created',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { amr: claims.amr },
    });
    return {
      token,
      sessionId: session.id,
      expiresAt: session.expires_at,
      user: { id: user.id, displayName: user.display_name },
    };
  }

  /** Validates a session token; refreshes last_seen_at at most every few minutes. */
  async authenticate(token: string, viaCookie: boolean): Promise<SessionInfo | null> {
    const row = await this.authDb
      .selectFrom('identity.session as s')
      .innerJoin('identity.user_account as u', 'u.id', 's.user_id')
      .select([
        's.id',
        's.user_id',
        's.amr',
        's.mfa_verified_at',
        's.last_seen_at',
        'u.person_id',
        'u.status',
        'u.is_home_region',
        's.impersonation_id',
        's.impersonator_staff_id',
        's.impersonator_name',
        's.impersonation_ticket',
        's.restricted_tenant_id',
        's.expires_at',
      ])
      .where('s.token_hash', '=', hashToken(token))
      .where('s.revoked_at', 'is', null)
      .where('s.expires_at', '>', new Date())
      .executeTakeFirst();
    if (!row || row.status !== 'active') return null;
    if (Date.now() - row.last_seen_at.getTime() > TOUCH_AFTER_MS) {
      await this.authDb
        .updateTable('identity.session')
        .set({ last_seen_at: new Date() })
        .where('id', '=', row.id)
        .execute();
    }
    return {
      sessionId: row.id,
      userId: row.user_id,
      personId: row.person_id,
      amr: row.amr,
      mfaSatisfied: row.mfa_verified_at !== null,
      isHomeRegion: row.is_home_region,
      viaCookie,
      impersonation: row.impersonation_id
        ? {
            id: row.impersonation_id,
            staffId: row.impersonator_staff_id!,
            staffName: row.impersonator_name ?? 'Platform staff',
            ticketRef: row.impersonation_ticket ?? '',
            tenantId: row.restricted_tenant_id!,
            endsAt: row.expires_at,
          }
        : undefined,
    };
  }

  async list(userId: string, currentSessionId: string) {
    const rows = await this.authDb
      .selectFrom('identity.session')
      .select(['id', 'user_agent', 'ip', 'amr', 'created_at', 'last_seen_at', 'expires_at'])
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', new Date())
      // Impersonation sessions are not the person's own devices; the tenant audit log shows them.
      .where('impersonation_id', 'is', null)
      .orderBy('last_seen_at', 'desc')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      device: r.user_agent,
      ip: r.ip,
      signedInWith: r.amr,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      expiresAt: r.expires_at,
      current: r.id === currentSessionId,
    }));
  }

  async revoke(
    userId: string,
    sessionId: string,
    meta: { ip: string | null; userAgent: string | null },
  ): Promise<void> {
    const r = await this.authDb
      .updateTable('identity.session')
      .set({ revoked_at: new Date() })
      .where('id', '=', sessionId)
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Session');
    await recordSecurityEvent(this.authDb, {
      userId,
      event: 'session.revoked',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { sessionId },
    });
  }

  async revokeOthers(userId: string, keepSessionId: string): Promise<void> {
    await this.authDb
      .updateTable('identity.session')
      .set({ revoked_at: new Date() })
      .where('user_id', '=', userId)
      .where('id', '<>', keepSessionId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  async markMfaVerified(sessionId: string, method: AuthMethod = 'totp'): Promise<void> {
    await this.authDb
      .updateTable('identity.session')
      .set({ mfa_verified_at: new Date(), amr: sql<string[]>`array_append(amr, ${method})` })
      .where('id', '=', sessionId)
      .execute();
  }

  async sessionCreatedAt(sessionId: string): Promise<Date> {
    const r = await this.authDb
      .selectFrom('identity.session')
      .select('created_at')
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow();
    return r.created_at;
  }
}
