import { Inject, Injectable } from '@nestjs/common';
import {
  type AuthenticationResponseJSON,
  type AuthMethod,
  decryptSecret,
  generateRecoveryCodes,
  generateToken,
  hashRecoveryCode,
  hashToken,
  isRecoveryCodeShape,
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  type RegistrationResponseJSON,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
  verifyTotp,
  type WebAuthnRelyingParty,
} from '@edusaas/identity';
import { AppError, badRequest, conflict, notFound } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { recordSecurityEvent } from './security-events';

const MFA_TTL_MS = 5 * 60_000;
const WEBAUTHN_TTL_MS = 5 * 60_000;
const MAX_CODE_ATTEMPTS = 5;
const MAX_PASSKEYS = 10;

export type MfaMethod = 'totp' | 'passkey' | 'recovery';

export type MfaBeginResult =
  | { status: 'ok'; amr: AuthMethod[] }
  | { status: 'mfa_required'; mfaToken: string; methods: MfaMethod[] };

export type MfaProof = { code: string } | { passkey: AuthenticationResponseJSON };

interface Meta {
  ip?: string | null;
  userAgent?: string | null;
}

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'The details you entered are not correct');

/**
 * Second factors for tenant users, all kept in the person's home region
 * (ADR 0003, ADR 0004): TOTP, passkeys and one-use recovery codes. Used at
 * sign-in (called by the auth edge) and from security settings (/v1/me).
 */
@Injectable()
export class MfaService {
  readonly rp: WebAuthnRelyingParty;

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
  ) {
    this.rp = {
      name: env.WEBAUTHN_RP_NAME,
      id: env.WEBAUTHN_RP_ID,
      origins: env.WEBAUTHN_ORIGINS.split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    };
  }

  /** Which second factors the user has set up. */
  async methods(userId: string): Promise<MfaMethod[]> {
    const [totp, passkeys, codes] = await Promise.all([
      this.authDb
        .selectFrom('identity.mfa_factor')
        .select('id')
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is not', null)
        .executeTakeFirst(),
      this.authDb
        .selectFrom('identity.passkey')
        .select('id')
        .where('user_id', '=', userId)
        .limit(1)
        .executeTakeFirst(),
      this.authDb
        .selectFrom('identity.recovery_code')
        .select('code_hash')
        .where('user_id', '=', userId)
        .where('used_at', 'is', null)
        .limit(1)
        .executeTakeFirst(),
    ]);
    const out: MfaMethod[] = [];
    if (passkeys) out.push('passkey');
    if (totp) out.push('totp');
    // Recovery codes only stand in for a factor; on their own they do not turn MFA on.
    if (codes && out.length) out.push('recovery');
    return out;
  }

  // ─── Sign-in (auth edge → home region) ───────────────────────────────────

  /** Home region only: asks for a second factor if the person has one set up, otherwise passes. */
  async begin(personId: string, amr: AuthMethod[]): Promise<MfaBeginResult> {
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'status'])
      .where('person_id', '=', personId)
      .where('is_home_region', '=', true)
      .executeTakeFirst();
    if (!user || user.status !== 'active') throw invalidCredentials();
    const methods = await this.methods(user.id);
    if (!methods.length) return { status: 'ok', amr };
    const token = generateToken();
    await this.authDb
      .insertInto('identity.mfa_challenge')
      .values({
        user_id: user.id,
        token_hash: hashToken(token),
        amr,
        expires_at: new Date(Date.now() + MFA_TTL_MS),
      })
      .execute();
    return { status: 'mfa_required', mfaToken: token, methods };
  }

  private async openChallenge(mfaToken: string) {
    const c = await this.authDb
      .selectFrom('identity.mfa_challenge as c')
      .innerJoin('identity.user_account as u', 'u.id', 'c.user_id')
      .select([
        'c.id',
        'c.user_id',
        'c.amr',
        'c.attempts',
        'c.expires_at',
        'c.consumed_at',
        'u.person_id',
        'u.display_name',
        'u.email',
        'u.phone',
      ])
      .where('c.token_hash', '=', hashToken(mfaToken))
      .executeTakeFirst();
    if (
      !c ||
      c.consumed_at ||
      c.expires_at.getTime() < Date.now() ||
      c.attempts >= MAX_CODE_ATTEMPTS
    )
      return null;
    return c;
  }

  /** WebAuthn options for signing in with a passkey as the second factor. */
  async passkeySignInOptions(mfaToken: string) {
    const c = await this.openChallenge(mfaToken);
    if (!c) throw invalidCredentials();
    const keys = await this.authDb
      .selectFrom('identity.passkey')
      .select(['credential_id', 'transports'])
      .where('user_id', '=', c.user_id)
      .execute();
    if (!keys.length) throw badRequest('no_passkeys', 'No passkeys are set up for this account');
    const options = await passkeyAuthenticationOptions(
      this.rp,
      keys.map((k) => ({ credentialId: k.credential_id, transports: k.transports })),
    );
    await this.authDb
      .insertInto('identity.webauthn_challenge')
      .values({
        user_id: c.user_id,
        purpose: 'authenticate',
        challenge: options.challenge,
        mfa_challenge_id: c.id,
        expires_at: new Date(Date.now() + WEBAUTHN_TTL_MS),
      })
      .execute();
    return options;
  }

  /** Verifies a TOTP code, a recovery code or a passkey response; returns the person and full amr. */
  async verify(
    mfaToken: string,
    proof: MfaProof,
    meta: Meta,
  ): Promise<{ personId: string; amr: AuthMethod[] }> {
    const c = await this.openChallenge(mfaToken);
    if (!c) throw invalidCredentials();
    const method = await this.check(c.user_id, c.id, proof, meta);
    if (!method) {
      await this.authDb
        .updateTable('identity.mfa_challenge')
        .set({ attempts: c.attempts + 1 })
        .where('id', '=', c.id)
        .execute();
      await recordSecurityEvent(this.authDb, {
        userId: c.user_id,
        event: 'login.mfa_failed',
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      throw invalidCredentials();
    }
    const consumed = await this.authDb
      .updateTable('identity.mfa_challenge')
      .set({ consumed_at: new Date() })
      .where('id', '=', c.id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (Number(consumed.numUpdatedRows) === 0) throw invalidCredentials();
    await recordSecurityEvent(this.authDb, {
      userId: c.user_id,
      event: 'login.mfa_passed',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { method },
    });
    return { personId: c.person_id, amr: [...(c.amr as AuthMethod[]), method] };
  }

  /** Checks one proof for a user. Returns the method used, or null. */
  private async check(
    userId: string,
    mfaChallengeId: string | null,
    proof: MfaProof,
    meta: Meta,
  ): Promise<AuthMethod | null> {
    if ('passkey' in proof)
      return (await this.checkPasskey(userId, mfaChallengeId, proof.passkey)) ? 'webauthn' : null;
    const code = proof.code.trim();
    if (/^\d{6}$/.test(code)) return (await this.checkTotp(userId, code)) ? 'totp' : null;
    if (isRecoveryCodeShape(code)) {
      const used = await this.authDb
        .updateTable('identity.recovery_code')
        .set({ used_at: new Date() })
        .where('user_id', '=', userId)
        .where('code_hash', '=', hashRecoveryCode(code))
        .where('used_at', 'is', null)
        .executeTakeFirst();
      if (Number(used.numUpdatedRows) === 0) return null;
      await recordSecurityEvent(this.authDb, {
        userId,
        event: 'mfa.recovery_code_used',
        ip: meta.ip,
        userAgent: meta.userAgent,
      });
      return 'recovery';
    }
    return null;
  }

  private async checkTotp(userId: string, code: string): Promise<boolean> {
    return this.authDb.transaction().execute(async (trx) => {
      const f = await trx
        .selectFrom('identity.mfa_factor')
        .select(['id', 'secret_encrypted', 'last_used_step'])
        .where('user_id', '=', userId)
        .where('confirmed_at', 'is not', null)
        .forUpdate()
        .executeTakeFirst();
      if (!f) return false;
      const step = verifyTotp(
        decryptSecret(this.env.MFA_ENCRYPTION_KEY, f.secret_encrypted),
        code,
        f.last_used_step === null ? null : Number(f.last_used_step),
      );
      if (step === null) return false;
      await trx
        .updateTable('identity.mfa_factor')
        .set({ last_used_step: step })
        .where('id', '=', f.id)
        .execute();
      return true;
    });
  }

  private async checkPasskey(
    userId: string,
    mfaChallengeId: string | null,
    response: AuthenticationResponseJSON,
  ): Promise<boolean> {
    if (!response?.id) return false;
    const challenge = await this.authDb
      .selectFrom('identity.webauthn_challenge')
      .select(['id', 'challenge'])
      .where('user_id', '=', userId)
      .where('purpose', '=', 'authenticate')
      .where('consumed_at', 'is', null)
      .where('expires_at', '>', new Date())
      .$if(mfaChallengeId !== null, (q) => q.where('mfa_challenge_id', '=', mfaChallengeId))
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (!challenge) return false;
    await this.authDb
      .updateTable('identity.webauthn_challenge')
      .set({ consumed_at: new Date() })
      .where('id', '=', challenge.id)
      .execute();
    const key = await this.authDb
      .selectFrom('identity.passkey')
      .select(['id', 'credential_id', 'public_key', 'counter', 'transports'])
      .where('user_id', '=', userId)
      .where('credential_id', '=', response.id)
      .executeTakeFirst();
    if (!key) return false;
    const counter = await verifyPasskeyAuthentication(this.rp, response, challenge.challenge, {
      credentialId: key.credential_id,
      publicKey: new Uint8Array(key.public_key),
      counter: Number(key.counter),
      transports: key.transports,
    });
    if (counter === null) return false;
    await this.authDb
      .updateTable('identity.passkey')
      .set({ counter, last_used_at: new Date() })
      .where('id', '=', key.id)
      .execute();
    return true;
  }

  // ─── Security settings (/v1/me, home region) ─────────────────────────────

  async listPasskeys(userId: string) {
    const rows = await this.authDb
      .selectFrom('identity.passkey')
      .select(['id', 'name', 'created_at', 'last_used_at'])
      .where('user_id', '=', userId)
      .orderBy('created_at')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async passkeyRegistrationOptions(userId: string) {
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'display_name', 'email', 'phone'])
      .where('id', '=', userId)
      .executeTakeFirstOrThrow();
    const existing = await this.authDb
      .selectFrom('identity.passkey')
      .select(['credential_id', 'transports'])
      .where('user_id', '=', userId)
      .execute();
    if (existing.length >= MAX_PASSKEYS)
      throw conflict('too_many_passkeys', `You can have up to ${MAX_PASSKEYS} passkeys`);
    const options = await passkeyRegistrationOptions(
      this.rp,
      { id: user.id, name: user.email ?? user.phone ?? user.id, displayName: user.display_name },
      existing.map((k) => ({ credentialId: k.credential_id, transports: k.transports })),
    );
    await this.authDb
      .insertInto('identity.webauthn_challenge')
      .values({
        user_id: userId,
        purpose: 'register',
        challenge: options.challenge,
        expires_at: new Date(Date.now() + WEBAUTHN_TTL_MS),
      })
      .execute();
    return options;
  }

  async addPasskey(userId: string, response: RegistrationResponseJSON, name: string, meta: Meta) {
    const challenge = await this.authDb
      .updateTable('identity.webauthn_challenge')
      .set({ consumed_at: new Date() })
      .where('id', '=', (eb) =>
        eb
          .selectFrom('identity.webauthn_challenge')
          .select('id')
          .where('user_id', '=', userId)
          .where('purpose', '=', 'register')
          .where('consumed_at', 'is', null)
          .where('expires_at', '>', new Date())
          .orderBy('created_at', 'desc')
          .limit(1),
      )
      .returning('challenge')
      .executeTakeFirst();
    if (!challenge) throw badRequest('passkey_expired', 'The passkey request expired. Try again.');
    const key = await verifyPasskeyRegistration(this.rp, response, challenge.challenge);
    if (!key) throw badRequest('passkey_invalid', 'The passkey could not be verified. Try again.');
    try {
      const row = await this.authDb
        .insertInto('identity.passkey')
        .values({
          user_id: userId,
          credential_id: key.credentialId,
          public_key: Buffer.from(key.publicKey),
          counter: key.counter,
          transports: key.transports,
          name,
        })
        .returning(['id', 'name', 'created_at'])
        .executeTakeFirstOrThrow();
      await recordSecurityEvent(this.authDb, {
        userId,
        event: 'mfa.passkey_added',
        ip: meta.ip,
        userAgent: meta.userAgent,
        metadata: { name },
      });
      return { id: row.id, name: row.name, createdAt: row.created_at };
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict('passkey_exists', 'This passkey is already registered');
      throw e;
    }
  }

  async removePasskey(userId: string, passkeyId: string, meta: Meta) {
    const r = await this.authDb
      .deleteFrom('identity.passkey')
      .where('id', '=', passkeyId)
      .where('user_id', '=', userId)
      .returning('name')
      .executeTakeFirst();
    if (!r) throw notFound('Passkey');
    await recordSecurityEvent(this.authDb, {
      userId,
      event: 'mfa.passkey_removed',
      ip: meta.ip,
      userAgent: meta.userAgent,
      metadata: { name: r.name },
    });
  }

  /** New set of ten codes; the old set stops working. Needs another second factor first. */
  async generateRecoveryCodes(userId: string, meta: Meta): Promise<string[]> {
    const methods = (await this.methods(userId)).filter((m) => m !== 'recovery');
    if (!methods.length)
      throw conflict('mfa_not_enrolled', 'Set up an authenticator app or a passkey first');
    const { codes, hashes } = generateRecoveryCodes();
    await this.authDb.transaction().execute(async (trx) => {
      await trx.deleteFrom('identity.recovery_code').where('user_id', '=', userId).execute();
      await trx
        .insertInto('identity.recovery_code')
        .values(hashes.map((h) => ({ user_id: userId, code_hash: h })))
        .execute();
    });
    await recordSecurityEvent(this.authDb, {
      userId,
      event: 'mfa.recovery_codes_generated',
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    return codes;
  }

  async recoveryCodesLeft(userId: string): Promise<number> {
    const r = await this.authDb
      .selectFrom('identity.recovery_code')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('used_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }
}
