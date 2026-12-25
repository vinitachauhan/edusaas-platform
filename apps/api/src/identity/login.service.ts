import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { generateOtp, hashToken, type AuthMethod, type Identifier } from '@edusaas/identity';
import { AppError, notFound, tooManyRequests } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { RATE_LIMITER, type RateLimiter } from '../infra/rate-limiter';
import { verifyPassword } from './passwords';
import { recordSecurityEvent } from './security-events';

const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_ATTEMPTS = 5;

interface Meta {
  ip?: string | null;
  userAgent?: string | null;
}

export interface FirstFactorResult {
  personId: string;
  amr: AuthMethod[];
}

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'The details you entered are not correct');

/**
 * Login steps called by the auth edge (internal API). The edge orchestrates:
 * first factor (password at the home region, or OTP at a region that holds the
 * identifier) → MFA at the home region (MfaService) → assertion. See ADR 0003.
 */
@Injectable()
export class LoginService {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
  ) {}

  private async limit(key: string, max: number, windowSeconds: number) {
    const r = await this.limiter.hit(key, max, windowSeconds);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
  }

  private userByPerson(personId: string) {
    return this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'password_hash', 'is_home_region', 'status', 'email', 'phone'])
      .where('person_id', '=', personId)
      .executeTakeFirst();
  }

  async passwordFirstFactor(
    personId: string,
    password: string,
    meta: Meta,
  ): Promise<FirstFactorResult> {
    await this.limit(`pwd:person:${personId}`, 10, 15 * 60);
    if (meta.ip) await this.limit(`pwd:ip:${meta.ip}`, 100, 15 * 60);
    const user = await this.userByPerson(personId);
    const usable = user && user.is_home_region && user.status === 'active';
    const ok = await verifyPassword(usable ? user.password_hash : null, password);
    if (!ok || !user) {
      await recordSecurityEvent(this.authDb, {
        userId: user?.id ?? null,
        event: 'login.failed',
        ip: meta.ip,
        userAgent: meta.userAgent,
        metadata: { method: 'pwd' },
      });
      throw invalidCredentials();
    }
    await recordSecurityEvent(this.authDb, {
      userId: user.id,
      event: 'login.first_factor',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'pwd' },
    });
    return { personId, amr: ['pwd'] };
  }

  /** Sends a login code if this region's account for the person holds that identifier. */
  async startOtp(
    personId: string,
    identifier: Identifier,
    meta: Meta,
  ): Promise<{ challengeId: string }> {
    await this.limit(`otp:person:${personId}`, 5, 15 * 60);
    const user = await this.userByPerson(personId);
    const holds =
      user &&
      user.status === 'active' &&
      (identifier.kind === 'email'
        ? user.email === identifier.value
        : user.phone === identifier.value);
    if (!user || !holds) throw notFound('Identifier');

    const code = generateOtp();
    const challenge = await this.authDb
      .insertInto('identity.otp_challenge')
      .values({
        user_id: user.id,
        purpose: 'login',
        channel: identifier.kind === 'email' ? 'email' : 'sms',
        code_hash: 'pending',
        expires_at: new Date(Date.now() + OTP_TTL_MS),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    // Bind the code to the challenge so a code hash is useless for any other challenge.
    await this.authDb
      .updateTable('identity.otp_challenge')
      .set({ code_hash: hashToken(`${challenge.id}:${code}`) })
      .where('id', '=', challenge.id)
      .execute();
    await this.sender.send({
      channel: identifier.kind === 'email' ? 'email' : 'sms',
      to: identifier.value,
      template: 'login_otp',
      params: { code },
    });
    await recordSecurityEvent(this.authDb, {
      userId: user.id,
      event: 'otp.sent',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { channel: identifier.kind },
    });
    return { challengeId: challenge.id };
  }

  async verifyOtp(challengeId: string, code: string, meta: Meta): Promise<FirstFactorResult> {
    const result = await this.authDb.transaction().execute(async (trx) => {
      const c = await trx
        .selectFrom('identity.otp_challenge as c')
        .innerJoin('identity.user_account as u', 'u.id', 'c.user_id')
        .select([
          'c.id',
          'c.user_id',
          'c.code_hash',
          'c.attempts',
          'c.expires_at',
          'c.consumed_at',
          'c.channel',
          'u.person_id',
          'u.status',
        ])
        .where('c.id', '=', challengeId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !c ||
        c.consumed_at ||
        c.expires_at.getTime() < Date.now() ||
        c.attempts >= MAX_CODE_ATTEMPTS ||
        c.status !== 'active'
      ) {
        return null;
      }
      if (c.code_hash !== hashToken(`${c.id}:${code}`)) {
        await trx
          .updateTable('identity.otp_challenge')
          .set({ attempts: c.attempts + 1 })
          .where('id', '=', c.id)
          .execute();
        return { failedUser: c.user_id };
      }
      await trx
        .updateTable('identity.otp_challenge')
        .set({ consumed_at: new Date() })
        .where('id', '=', c.id)
        .execute();
      const verified =
        c.channel === 'email'
          ? { email_verified_at: new Date() }
          : { phone_verified_at: new Date() };
      await trx
        .updateTable('identity.user_account')
        .set(verified)
        .where('id', '=', c.user_id)
        .execute();
      return { userId: c.user_id, personId: c.person_id };
    });
    if (!result || 'failedUser' in result) {
      await recordSecurityEvent(this.authDb, {
        userId: result?.failedUser ?? null,
        event: 'login.failed',
        ip: meta.ip,
        userAgent: meta.userAgent,
        metadata: { method: 'otp' },
      });
      throw invalidCredentials();
    }
    await recordSecurityEvent(this.authDb, {
      userId: result.userId,
      event: 'login.first_factor',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method: 'otp' },
    });
    return { personId: result.personId, amr: ['otp'] };
  }

  /** Tenants in this region where the person is an active member (for the edge's tenant switcher). */
  async membershipsOf(personId: string) {
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select('id')
      .where('person_id', '=', personId)
      .executeTakeFirst();
    if (!user) return [];
    // Memberships live with each tenant's data: the shared database and every dedicated
    // one (ADR 0015 section 2). A tenant left behind by a move is listed only where it lives.
    const lists = await Promise.all(
      this.pools.all().map(async (pool) => {
        const rows = await this.membershipsIn(pool.auth, user.id);
        const out = [];
        for (const r of rows)
          if (((await this.pools.route(r.tenantId)).databaseKey ?? null) === pool.key) out.push(r);
        return out;
      }),
    );
    return lists.flat().sort((a, b) => a.name.localeCompare(b.name));
  }

  private membershipsIn(db: RegionDb, userId: string) {
    return db.transaction().execute(async (trx) => {
      await sql`select set_config('app.user_id', ${userId}, true)`.execute(trx);
      const rows = await trx
        .selectFrom('app.membership as m')
        .innerJoin('app.tenant as t', 't.tenant_id', 'm.tenant_id')
        .leftJoin('app.role_assignment as ra', 'ra.membership_id', 'm.id')
        .leftJoin('app.role as r', (j) =>
          j.onRef('r.id', '=', 'ra.role_id').on('r.enabled', '=', true),
        )
        .select([
          't.tenant_id',
          't.name',
          't.subdomain',
          't.org_type',
          't.subscription_state',
          sql<
            string[]
          >`coalesce(array_agg(distinct r.name) filter (where r.name is not null), '{}')`.as(
            'roles',
          ),
        ])
        .where('m.status', '=', 'active')
        .where('t.subscription_state', '<>', 'deleted')
        .groupBy(['t.tenant_id', 't.name', 't.subdomain', 't.org_type', 't.subscription_state'])
        .orderBy('t.name')
        .execute();
      return rows.map((r) => ({
        tenantId: r.tenant_id,
        name: r.name,
        subdomain: r.subdomain,
        orgType: r.org_type,
        subscriptionState: r.subscription_state,
        roles: r.roles,
      }));
    });
  }
}
