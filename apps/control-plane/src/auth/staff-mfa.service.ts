import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { AppError, badRequest, conflict, notFound } from '@edusaas/http';
import {
  type AuthenticationResponseJSON,
  type AuthMethod,
  decryptSecret,
  encryptSecret,
  generateRecoveryCodes,
  hashRecoveryCode,
  isRecoveryCodeShape,
  newTotpSecret,
  passkeyAuthenticationOptions,
  passkeyRegistrationOptions,
  type RegistrationResponseJSON,
  totpUri,
  verifyPasskeyAuthentication,
  verifyPasskeyRegistration,
  verifyTotp,
  type WebAuthnRelyingParty,
} from '@edusaas/identity';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

export type StaffMfaMethod = 'totp' | 'passkey' | 'recovery';
export type MfaProof = { code: string } | { passkey: AuthenticationResponseJSON };

const WEBAUTHN_TTL_MS = 5 * 60_000;
const MAX_PASSKEYS = 10;

/** Staff second factors (ADR 0004). Mandatory: every staff sign-in uses one. */
@Injectable()
export class StaffMfa {
  readonly rp: WebAuthnRelyingParty;

  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
  ) {
    this.rp = {
      name: env.WEBAUTHN_RP_NAME,
      id: env.WEBAUTHN_RP_ID,
      origins: [new URL(env.ADMIN_APP_URL).origin],
    };
  }

  async methods(staffId: string): Promise<StaffMfaMethod[]> {
    const [totp, passkey, code] = await Promise.all([
      this.db
        .selectFrom('platform.staff_totp')
        .select('staff_id')
        .where('staff_id', '=', staffId)
        .where('confirmed_at', 'is not', null)
        .executeTakeFirst(),
      this.db
        .selectFrom('platform.staff_passkey')
        .select('id')
        .where('staff_id', '=', staffId)
        .limit(1)
        .executeTakeFirst(),
      this.db
        .selectFrom('platform.staff_recovery_code')
        .select('code_hash')
        .where('staff_id', '=', staffId)
        .where('used_at', 'is', null)
        .limit(1)
        .executeTakeFirst(),
    ]);
    const out: StaffMfaMethod[] = [];
    if (passkey) out.push('passkey');
    if (totp) out.push('totp');
    if (code && out.length) out.push('recovery');
    return out;
  }

  // ─── Proofs ──────────────────────────────────────────────────────────────

  /** Options for a passkey sign-in; the challenge is returned for the caller to keep. */
  async signInOptions(staffId: string) {
    const keys = await this.db
      .selectFrom('platform.staff_passkey')
      .select(['credential_id', 'transports'])
      .where('staff_id', '=', staffId)
      .execute();
    if (!keys.length) throw badRequest('no_passkeys', 'No passkeys are set up for this account');
    return passkeyAuthenticationOptions(
      this.rp,
      keys.map((k) => ({ credentialId: k.credential_id, transports: k.transports })),
    );
  }

  /** Checks one proof. `webauthnChallenge` is the challenge issued by signInOptions. */
  async check(
    staffId: string,
    proof: MfaProof,
    webauthnChallenge: string | null,
  ): Promise<AuthMethod | null> {
    if ('passkey' in proof) {
      if (!webauthnChallenge || !proof.passkey?.id) return null;
      const key = await this.db
        .selectFrom('platform.staff_passkey')
        .select(['id', 'credential_id', 'public_key', 'counter', 'transports'])
        .where('staff_id', '=', staffId)
        .where('credential_id', '=', proof.passkey.id)
        .executeTakeFirst();
      if (!key) return null;
      const counter = await verifyPasskeyAuthentication(this.rp, proof.passkey, webauthnChallenge, {
        credentialId: key.credential_id,
        publicKey: new Uint8Array(key.public_key),
        counter: Number(key.counter),
        transports: key.transports,
      });
      if (counter === null) return null;
      await this.db
        .updateTable('platform.staff_passkey')
        .set({ counter, last_used_at: new Date() })
        .where('id', '=', key.id)
        .execute();
      return 'webauthn';
    }
    const code = proof.code.trim();
    if (/^\d{6}$/.test(code)) return (await this.checkTotp(staffId, code)) ? 'totp' : null;
    if (isRecoveryCodeShape(code)) {
      const r = await this.db
        .updateTable('platform.staff_recovery_code')
        .set({ used_at: new Date() })
        .where('staff_id', '=', staffId)
        .where('code_hash', '=', hashRecoveryCode(code))
        .where('used_at', 'is', null)
        .executeTakeFirst();
      return Number(r.numUpdatedRows) > 0 ? 'recovery' : null;
    }
    return null;
  }

  private async checkTotp(staffId: string, code: string): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      const f = await trx
        .selectFrom('platform.staff_totp')
        .select(['secret_encrypted', 'last_used_step'])
        .where('staff_id', '=', staffId)
        .where('confirmed_at', 'is not', null)
        .forUpdate()
        .executeTakeFirst();
      if (!f) return false;
      const step = verifyTotp(
        decryptSecret(this.env.STAFF_MFA_ENCRYPTION_KEY, f.secret_encrypted),
        code,
        f.last_used_step === null ? null : Number(f.last_used_step),
      );
      if (step === null) return false;
      await trx
        .updateTable('platform.staff_totp')
        .set({ last_used_step: step })
        .where('staff_id', '=', staffId)
        .execute();
      return true;
    });
  }

  // ─── Enrolment and settings ──────────────────────────────────────────────

  async totpSetup(staffId: string, email: string) {
    const existing = await this.db
      .selectFrom('platform.staff_totp')
      .select('confirmed_at')
      .where('staff_id', '=', staffId)
      .executeTakeFirst();
    if (existing?.confirmed_at)
      throw conflict('mfa_already_enrolled', 'An authenticator app is already set up');
    const secret = newTotpSecret();
    const encrypted = encryptSecret(this.env.STAFF_MFA_ENCRYPTION_KEY, secret);
    await this.db
      .insertInto('platform.staff_totp')
      .values({ staff_id: staffId, secret_encrypted: encrypted })
      .onConflict((oc) =>
        oc
          .column('staff_id')
          .doUpdateSet({ secret_encrypted: encrypted, confirmed_at: null, last_used_step: null }),
      )
      .execute();
    return { secret, otpauthUrl: totpUri(secret, `admin:${email}`) };
  }

  async totpConfirm(staffId: string, code: string): Promise<void> {
    const f = await this.db
      .selectFrom('platform.staff_totp')
      .select(['secret_encrypted', 'confirmed_at'])
      .where('staff_id', '=', staffId)
      .executeTakeFirst();
    if (!f || f.confirmed_at) throw conflict('no_pending_mfa', 'Start authenticator setup first');
    const step = verifyTotp(
      decryptSecret(this.env.STAFF_MFA_ENCRYPTION_KEY, f.secret_encrypted),
      code,
      null,
    );
    if (step === null)
      throw badRequest('invalid_code', 'That code is not correct. Check your authenticator app.');
    await this.db
      .updateTable('platform.staff_totp')
      .set({ confirmed_at: new Date(), last_used_step: step })
      .where('staff_id', '=', staffId)
      .execute();
  }

  async removeTotp(staffId: string): Promise<void> {
    await this.requireAnotherFactor(staffId, 'totp');
    await this.db.deleteFrom('platform.staff_totp').where('staff_id', '=', staffId).execute();
  }

  async listPasskeys(staffId: string) {
    const rows = await this.db
      .selectFrom('platform.staff_passkey')
      .select(['id', 'name', 'created_at', 'last_used_at'])
      .where('staff_id', '=', staffId)
      .orderBy('created_at')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async passkeyRegistrationOptions(staffId: string, email: string, displayName: string) {
    const existing = await this.db
      .selectFrom('platform.staff_passkey')
      .select(['credential_id', 'transports'])
      .where('staff_id', '=', staffId)
      .execute();
    if (existing.length >= MAX_PASSKEYS)
      throw conflict('too_many_passkeys', `You can have up to ${MAX_PASSKEYS} passkeys`);
    const options = await passkeyRegistrationOptions(
      this.rp,
      { id: staffId, name: email, displayName },
      existing.map((k) => ({ credentialId: k.credential_id, transports: k.transports })),
    );
    await this.db
      .insertInto('platform.auth_challenge')
      .values({
        purpose: 'webauthn_register',
        staff_id: staffId,
        payload: { challenge: options.challenge },
        expires_at: new Date(Date.now() + WEBAUTHN_TTL_MS),
      })
      .execute();
    return options;
  }

  async addPasskey(staffId: string, response: RegistrationResponseJSON, name: string) {
    const ch = await this.db
      .updateTable('platform.auth_challenge')
      .set({ consumed_at: new Date() })
      .where('id', '=', (eb) =>
        eb
          .selectFrom('platform.auth_challenge')
          .select('id')
          .where('staff_id', '=', staffId)
          .where('purpose', '=', 'webauthn_register')
          .where('consumed_at', 'is', null)
          .where('expires_at', '>', new Date())
          .orderBy('created_at', 'desc')
          .limit(1),
      )
      .returning('payload')
      .executeTakeFirst();
    const challenge = typeof ch?.payload?.challenge === 'string' ? ch.payload.challenge : null;
    if (!challenge) throw badRequest('passkey_expired', 'The passkey request expired. Try again.');
    const key = await verifyPasskeyRegistration(this.rp, response, challenge);
    if (!key) throw badRequest('passkey_invalid', 'The passkey could not be verified. Try again.');
    try {
      const row = await this.db
        .insertInto('platform.staff_passkey')
        .values({
          staff_id: staffId,
          credential_id: key.credentialId,
          public_key: Buffer.from(key.publicKey),
          counter: key.counter,
          transports: key.transports,
          name,
        })
        .returning(['id', 'name', 'created_at'])
        .executeTakeFirstOrThrow();
      return { id: row.id, name: row.name, createdAt: row.created_at };
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict('passkey_exists', 'This passkey is already registered');
      throw e;
    }
  }

  async removePasskey(staffId: string, passkeyId: string): Promise<string> {
    const count = await this.db
      .selectFrom('platform.staff_passkey')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('staff_id', '=', staffId)
      .executeTakeFirstOrThrow();
    if (Number(count.n) <= 1) await this.requireAnotherFactor(staffId, 'passkey');
    const r = await this.db
      .deleteFrom('platform.staff_passkey')
      .where('id', '=', passkeyId)
      .where('staff_id', '=', staffId)
      .returning('name')
      .executeTakeFirst();
    if (!r) throw notFound('Passkey');
    return r.name;
  }

  async generateRecoveryCodes(staffId: string): Promise<string[]> {
    if (!(await this.methods(staffId)).some((m) => m !== 'recovery'))
      throw conflict('mfa_not_enrolled', 'Set up an authenticator app or a passkey first');
    const { codes, hashes } = generateRecoveryCodes();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('platform.staff_recovery_code')
        .where('staff_id', '=', staffId)
        .execute();
      await trx
        .insertInto('platform.staff_recovery_code')
        .values(hashes.map((h) => ({ staff_id: staffId, code_hash: h })))
        .execute();
    });
    return codes;
  }

  async recoveryCodesLeft(staffId: string): Promise<number> {
    const r = await this.db
      .selectFrom('platform.staff_recovery_code')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('staff_id', '=', staffId)
      .where('used_at', 'is', null)
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** MFA is mandatory for staff: the last real factor cannot be removed. */
  private async requireAnotherFactor(staffId: string, removing: 'totp' | 'passkey') {
    const others = (await this.methods(staffId)).filter((m) => m !== 'recovery' && m !== removing);
    if (!others.length)
      throw new AppError(
        409,
        'last_factor',
        'Add another authenticator app or passkey before removing this one',
      );
  }

  /** Clears every factor (a Super Admin resetting a lost device). */
  async resetAll(staffId: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('platform.staff_totp').where('staff_id', '=', staffId).execute();
      await trx.deleteFrom('platform.staff_passkey').where('staff_id', '=', staffId).execute();
      await trx
        .deleteFrom('platform.staff_recovery_code')
        .where('staff_id', '=', staffId)
        .execute();
      await sql`delete from platform.auth_challenge where staff_id = ${staffId}`.execute(trx);
    });
  }
}
