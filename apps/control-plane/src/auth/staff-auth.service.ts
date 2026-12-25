import { Inject, Injectable } from '@nestjs/common';
import { AppError, badRequest, type RateLimiter, tooManyRequests } from '@edusaas/http';
import {
  type AuthMethod,
  generateToken,
  hashPassword,
  hashToken,
  passwordProblem,
  SsoError,
  type SsoProvider,
  type SsoRegistry,
  verifyPassword,
} from '@edusaas/identity';
import { PlatformAudit } from '../audit/platform-audit.service';
import { CONTROL_DB, type ControlDb, RATE_LIMITER, SSO_REGISTRY } from '../infra/tokens';
import { type MfaProof, StaffMfa, type StaffMfaMethod } from './staff-mfa.service';
import { StaffSessions } from './staff-sessions.service';

const MFA_TTL_MS = 5 * 60_000;
const SSO_TTL_MS = 10 * 60_000;
const MAX_MFA_ATTEMPTS = 5;

export interface Meta {
  ip: string | null;
  userAgent: string | null;
}

export type SignInOutcome =
  | { status: 'mfa_required'; mfaToken: string; methods: StaffMfaMethod[] }
  /** No second factor yet: the session can only set one up (mandatory MFA). */
  | { status: 'enrollment_required'; token: string; expiresAt: Date }
  | { status: 'signed_in'; token: string; expiresAt: Date };

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'The details you entered are not correct');

/**
 * Staff sign-in (ADR 0004): invite only. First factor is a password or
 * Google/Microsoft sign-in; the second factor (TOTP, passkey or recovery code)
 * is asked for on every sign-in. Staff without one get an enrolment-only session.
 */
@Injectable()
export class StaffAuthService {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    @Inject(SSO_REGISTRY) private readonly sso: SsoRegistry,
    private readonly mfa: StaffMfa,
    private readonly sessions: StaffSessions,
    private readonly audit: PlatformAudit,
  ) {}

  private async limit(key: string, max: number, windowSeconds: number) {
    const r = await this.limiter.hit(key, max, windowSeconds);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
  }

  async password(email: string, password: string, meta: Meta): Promise<SignInOutcome> {
    const normalized = email.trim().toLowerCase();
    if (meta.ip) await this.limit(`cp:ip:${meta.ip}`, 30, 15 * 60);
    await this.limit(`cp:email:${normalized}`, 10, 15 * 60);
    const staff = await this.db
      .selectFrom('platform.staff')
      .select(['id', 'email', 'status', 'password_hash'])
      .where('email', '=', normalized)
      .executeTakeFirst();
    const ok = staff?.password_hash ? await verifyPassword(staff.password_hash, password) : false;
    if (!staff || !ok || staff.status === 'disabled') {
      if (!staff?.password_hash) await new Promise((r) => setTimeout(r, 150 + Math.random() * 150));
      if (staff)
        await this.audit.record(null, {
          action: 'staff.sign_in_failed',
          target: { type: 'staff', id: staff.id },
          metadata: { method: 'pwd', ip: meta.ip },
        });
      throw invalidCredentials();
    }
    return this.afterFirstFactor(staff.id, ['pwd'], meta);
  }

  private async afterFirstFactor(
    staffId: string,
    amr: AuthMethod[],
    meta: Meta,
  ): Promise<SignInOutcome> {
    const methods = await this.mfa.methods(staffId);
    if (!methods.length) {
      const s = await this.sessions.create(staffId, amr, meta);
      return { status: 'enrollment_required', ...s };
    }
    const mfaToken = generateToken();
    await this.db
      .insertInto('platform.auth_challenge')
      .values({
        purpose: 'mfa',
        staff_id: staffId,
        token_hash: hashToken(mfaToken),
        payload: { amr },
        expires_at: new Date(Date.now() + MFA_TTL_MS),
      })
      .execute();
    return { status: 'mfa_required', mfaToken, methods };
  }

  private async openMfa(mfaToken: string) {
    const c = await this.db
      .selectFrom('platform.auth_challenge')
      .select(['id', 'staff_id', 'payload', 'attempts', 'expires_at', 'consumed_at'])
      .where('purpose', '=', 'mfa')
      .where('token_hash', '=', hashToken(mfaToken))
      .executeTakeFirst();
    if (
      !c?.staff_id ||
      c.consumed_at ||
      c.expires_at.getTime() < Date.now() ||
      c.attempts >= MAX_MFA_ATTEMPTS
    )
      throw invalidCredentials();
    return { ...c, staff_id: c.staff_id };
  }

  async passkeyOptions(mfaToken: string, meta: Meta) {
    if (meta.ip) await this.limit(`cp:mfa:ip:${meta.ip}`, 30, 15 * 60);
    const c = await this.openMfa(mfaToken);
    const options = await this.mfa.signInOptions(c.staff_id);
    await this.db
      .updateTable('platform.auth_challenge')
      .set({ payload: { ...c.payload, webauthnChallenge: options.challenge } })
      .where('id', '=', c.id)
      .execute();
    return options;
  }

  async verifyMfa(mfaToken: string, proof: MfaProof, meta: Meta): Promise<SignInOutcome> {
    if (meta.ip) await this.limit(`cp:mfa:ip:${meta.ip}`, 30, 15 * 60);
    const c = await this.openMfa(mfaToken);
    const webauthnChallenge =
      typeof c.payload.webauthnChallenge === 'string' ? c.payload.webauthnChallenge : null;
    const method = await this.mfa.check(c.staff_id, proof, webauthnChallenge);
    if (!method) {
      await this.db
        .updateTable('platform.auth_challenge')
        .set({ attempts: c.attempts + 1 })
        .where('id', '=', c.id)
        .execute();
      await this.audit.record(null, {
        action: 'staff.mfa_failed',
        target: { type: 'staff', id: c.staff_id },
        metadata: { ip: meta.ip },
      });
      throw invalidCredentials();
    }
    const consumed = await this.db
      .updateTable('platform.auth_challenge')
      .set({ consumed_at: new Date() })
      .where('id', '=', c.id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (Number(consumed.numUpdatedRows) === 0) throw invalidCredentials();
    const staff = await this.db
      .selectFrom('platform.staff')
      .select(['status', 'email'])
      .where('id', '=', c.staff_id)
      .executeTakeFirst();
    if (!staff || staff.status === 'disabled') throw invalidCredentials();
    const amr = [...((c.payload.amr as AuthMethod[] | undefined) ?? []), method];
    const s = await this.sessions.create(c.staff_id, amr, meta);
    await this.audit.record(
      { staffId: c.staff_id, email: staff.email, ip: meta.ip },
      { action: 'staff.signed_in', target: { type: 'staff', id: c.staff_id }, metadata: { amr } },
    );
    return { status: 'signed_in', ...s };
  }

  // ─── Invites ─────────────────────────────────────────────────────────────

  private async liveInvite(token: string) {
    const i = await this.db
      .selectFrom('platform.staff_invite as i')
      .innerJoin('platform.staff as s', 's.id', 'i.staff_id')
      .select(['i.id', 'i.staff_id', 's.email', 's.display_name', 's.status'])
      .where('i.token_hash', '=', hashToken(token))
      .where('i.accepted_at', 'is', null)
      .where('i.revoked_at', 'is', null)
      .where('i.expires_at', '>', new Date())
      .executeTakeFirst();
    if (!i || i.status !== 'invited')
      throw new AppError(
        410,
        'invite_invalid',
        'This invitation has expired or was already used. Ask for a new one.',
      );
    return i;
  }

  async inspectInvite(token: string) {
    const i = await this.liveInvite(token);
    return { email: i.email, displayName: i.display_name, ssoProviders: this.sso.enabled() };
  }

  /** Sets the password; returns an enrolment-only session (the next step is a second factor). */
  async acceptInvite(token: string, password: string, meta: Meta): Promise<SignInOutcome> {
    if (meta.ip) await this.limit(`cp:invite:ip:${meta.ip}`, 20, 15 * 60);
    const i = await this.liveInvite(token);
    const problem = passwordProblem(password);
    if (problem) throw badRequest('weak_password', problem);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.staff_invite')
        .set({ accepted_at: new Date() })
        .where('id', '=', i.id)
        .execute();
      await trx
        .updateTable('platform.staff')
        .set({ password_hash: await hashPassword(password), updated_at: new Date() })
        .where('id', '=', i.staff_id)
        .execute();
    });
    await this.audit.record(
      { staffId: i.staff_id, email: i.email, ip: meta.ip },
      { action: 'staff.invite_accepted', target: { type: 'staff', id: i.staff_id } },
    );
    return this.afterFirstFactor(i.staff_id, ['pwd'], meta);
  }

  // ─── Google / Microsoft ──────────────────────────────────────────────────

  async ssoStart(provider: SsoProvider, inviteToken: string | null): Promise<string> {
    const client = await this.ssoClient(provider);
    const { url, pending } = await client.start();
    await this.db
      .insertInto('platform.auth_challenge')
      .values({
        purpose: 'sso',
        token_hash: hashToken(pending.state),
        payload: {
          provider,
          nonce: pending.nonce,
          codeVerifier: pending.codeVerifier,
          invite: inviteToken,
        },
        expires_at: new Date(Date.now() + SSO_TTL_MS),
      })
      .execute();
    return url;
  }

  /** Returns the sign-in outcome, or an error code for the console to show. */
  async ssoCallback(
    provider: SsoProvider,
    state: string,
    callbackUrl: URL,
    meta: Meta,
  ): Promise<SignInOutcome | { status: 'error'; code: string }> {
    const ch = await this.db
      .updateTable('platform.auth_challenge')
      .set({ consumed_at: new Date() })
      .where('purpose', '=', 'sso')
      .where('token_hash', '=', hashToken(state))
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', new Date())
      .returning('payload')
      .executeTakeFirst();
    const p = ch?.payload as
      | { provider?: string; nonce?: string; codeVerifier?: string; invite?: string | null }
      | undefined;
    if (!p?.nonce || !p.codeVerifier || p.provider !== provider)
      return { status: 'error', code: 'sso_expired' };
    const client = await this.ssoClient(provider);
    let identity;
    try {
      identity = await client.finish(callbackUrl, {
        state,
        nonce: p.nonce,
        codeVerifier: p.codeVerifier,
      });
    } catch (e) {
      if (e instanceof SsoError) return { status: 'error', code: 'sso_failed' };
      throw e;
    }

    const bound = await this.db
      .selectFrom('platform.staff_sso')
      .select('staff_id')
      .where('provider', '=', provider)
      .where('subject', '=', identity.subject)
      .executeTakeFirst();
    const staff = await this.db
      .selectFrom('platform.staff')
      .select(['id', 'email', 'status'])
      .$if(!!bound, (q) => q.where('id', '=', bound!.staff_id))
      .$if(!bound, (q) => q.where('email', '=', identity.email))
      .executeTakeFirst();
    if (!staff || staff.status === 'disabled') return { status: 'error', code: 'sso_no_account' };
    if (!bound) {
      const other = await this.db
        .selectFrom('platform.staff_sso')
        .select('subject')
        .where('provider', '=', provider)
        .where('staff_id', '=', staff.id)
        .executeTakeFirst();
      if (other) return { status: 'error', code: 'sso_mismatch' };
    }
    if (staff.status === 'invited') {
      // An invited person may accept the invitation with SSO instead of a password.
      if (!p.invite) return { status: 'error', code: 'sso_invite_required' };
      const invite = await this.liveInvite(p.invite).catch(() => null);
      if (!invite || invite.staff_id !== staff.id)
        return { status: 'error', code: 'sso_invite_required' };
      await this.db
        .updateTable('platform.staff_invite')
        .set({ accepted_at: new Date() })
        .where('id', '=', invite.id)
        .execute();
      await this.audit.record(
        { staffId: staff.id, email: staff.email, ip: meta.ip },
        {
          action: 'staff.invite_accepted',
          target: { type: 'staff', id: staff.id },
          metadata: { via: provider },
        },
      );
    }
    if (!bound) {
      await this.db
        .insertInto('platform.staff_sso')
        .values({ provider, subject: identity.subject, staff_id: staff.id })
        .onConflict((oc) => oc.doNothing())
        .execute();
    }
    return this.afterFirstFactor(staff.id, ['sso'], meta);
  }

  private async ssoClient(provider: SsoProvider) {
    const client = await this.sso.get(provider).catch(() => {
      throw new AppError(
        503,
        'sso_unavailable',
        'That sign-in provider is not reachable right now',
      );
    });
    if (!client) throw new AppError(404, 'not_found', 'That sign-in provider is not set up');
    return client;
  }
}
