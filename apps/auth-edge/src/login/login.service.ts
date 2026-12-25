import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  createEdgeSession,
  findPersonByIdentifier,
  getPerson,
  type PersonRecord,
} from '@edusaas/directory';
import { AppError, type RateLimiter, tooManyRequests } from '@edusaas/http';
import {
  generateToken,
  hashToken,
  identifierHmac,
  InvalidIdentifierError,
  normalizeIdentifier,
  type AuthMethod,
  type Identifier,
} from '@edusaas/identity';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { type Region, RegionCallError, RegionClient } from '../infra/region.client';
import { GLOBAL_DB, type GlobalDb, RATE_LIMITER } from '../infra/tokens';

const CALLING_CODES: Record<string, string> = { IN: '91', US: '1' };

export interface Meta {
  ip: string | null;
  userAgent: string | null;
}

export type LoginOutcome =
  | { status: 'signed_in'; token: string; expiresAt: Date; personId: string; regions: Region[] }
  | { status: 'mfa_required'; mfaToken: string; methods: MfaMethod[] };

export type MfaMethod = 'totp' | 'passkey' | 'recovery';
/** A TOTP or recovery code, or a WebAuthn assertion from the browser. */
export type MfaProof = { code: string } | { passkey: Record<string, unknown> };

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'The details you entered are not correct');

/**
 * Orchestrates sign-in across regions (IMPLEMENTATION_PLAN D4, ADR 0003):
 *   1. first factor – password at the person's home region, or a one-time code
 *      sent by a region whose account holds that email/phone
 *   2. MFA – always at the home region, whatever the first factor was
 *   3. edge session – from which per-region assertions are minted
 * Unknown identifiers get the same responses as known ones.
 */
@Injectable()
export class EdgeLoginService {
  constructor(
    @Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv,
    @Inject(GLOBAL_DB) private readonly db: GlobalDb,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    private readonly regions: RegionClient,
  ) {}

  parseIdentifier(raw: string, country?: string): Identifier {
    try {
      return normalizeIdentifier(raw, country ? CALLING_CODES[country.toUpperCase()] : undefined);
    } catch (e) {
      if (e instanceof InvalidIdentifierError)
        throw new AppError(400, 'invalid_identifier', e.message);
      throw e;
    }
  }

  private async limit(key: string, max: number, windowSeconds: number) {
    const r = await this.limiter.hit(key, max, windowSeconds);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
  }

  private async lookup(id: Identifier, meta: Meta): Promise<PersonRecord | null> {
    const hmac = identifierHmac(this.env.IDENTIFIER_PEPPER, id);
    if (meta.ip) await this.limit(`edge:ip:${meta.ip}`, 60, 15 * 60);
    await this.limit(`edge:id:${hmac}`, 15, 15 * 60);
    return findPersonByIdentifier(this.db, hmac);
  }

  async password(id: Identifier, password: string, meta: Meta): Promise<LoginOutcome> {
    const person = await this.lookup(id, meta);
    if (!person) {
      // Roughly match the time a real password check takes.
      await new Promise((r) => setTimeout(r, 150 + Math.random() * 150));
      throw invalidCredentials();
    }
    const first = await this.regions.call<{ personId: string; amr: AuthMethod[] }>(
      person.homeRegion,
      'POST',
      '/internal/v1/auth/password',
      {
        personId: person.personId,
        password,
        ...meta,
      },
    );
    return this.afterFirstFactor(person, first.amr, meta);
  }

  async startOtp(id: Identifier, meta: Meta): Promise<{ challengeId: string }> {
    const person = await this.lookup(id, meta);
    const decoy = { challengeId: `${this.env.DEFAULT_REGION}.${randomUUID()}` };
    if (!person) return decoy;
    const order = [person.homeRegion, ...person.regions.filter((r) => r !== person.homeRegion)];
    for (const region of order) {
      try {
        const r = await this.regions.call<{ challengeId: string }>(
          region,
          'POST',
          '/internal/v1/auth/otp/start',
          {
            personId: person.personId,
            identifier: id,
            ...meta,
          },
        );
        return { challengeId: `${region}.${r.challengeId}` };
      } catch (e) {
        if (e instanceof RegionCallError && e.status === 404) continue;
        throw e;
      }
    }
    return decoy;
  }

  async verifyOtp(challengeId: string, code: string, meta: Meta): Promise<LoginOutcome> {
    const [region, id] = challengeId.split('.');
    if (!region || !id || !this.regions.isKnown(region)) throw invalidCredentials();
    if (meta.ip) await this.limit(`edge:otp:ip:${meta.ip}`, 30, 15 * 60);
    let first: { personId: string; amr: AuthMethod[] };
    try {
      first = await this.regions.call(region, 'POST', '/internal/v1/auth/otp/verify', {
        challengeId: id,
        code,
        ...meta,
      });
    } catch (e) {
      if (e instanceof RegionCallError && (e.status === 400 || e.status === 401))
        throw invalidCredentials();
      throw e;
    }
    const person = await getPerson(this.db, first.personId);
    if (!person) throw invalidCredentials();
    return this.afterFirstFactor(person, first.amr, meta);
  }

  private splitMfaToken(mfaToken: string): { region: Region; token: string } {
    const dot = mfaToken.indexOf('.');
    const region = mfaToken.slice(0, dot);
    if (dot < 1 || !this.regions.isKnown(region)) throw invalidCredentials();
    return { region, token: mfaToken.slice(dot + 1) };
  }

  /** WebAuthn options for the passkey step; the home region keeps the challenge. */
  async passkeyOptions(mfaToken: string, meta: Meta): Promise<Record<string, unknown>> {
    const { region, token } = this.splitMfaToken(mfaToken);
    if (meta.ip) await this.limit(`edge:mfa:ip:${meta.ip}`, 30, 15 * 60);
    try {
      return await this.regions.call(region, 'POST', '/internal/v1/auth/mfa/passkey/options', {
        mfaToken: token,
      });
    } catch (e) {
      if (e instanceof RegionCallError && e.status === 401) throw invalidCredentials();
      throw e;
    }
  }

  async verifyMfa(mfaToken: string, proof: MfaProof, meta: Meta): Promise<LoginOutcome> {
    const { region, token } = this.splitMfaToken(mfaToken);
    if (meta.ip) await this.limit(`edge:mfa:ip:${meta.ip}`, 30, 15 * 60);
    let r: { personId: string; amr: AuthMethod[] };
    try {
      r = await this.regions.call(region, 'POST', '/internal/v1/auth/mfa/verify', {
        mfaToken: token,
        ...proof,
        ...meta,
      });
    } catch (e) {
      if (e instanceof RegionCallError && (e.status === 400 || e.status === 401))
        throw invalidCredentials();
      throw e;
    }
    const person = await getPerson(this.db, r.personId);
    if (!person) throw invalidCredentials();
    return this.signIn(person, r.amr, meta);
  }

  async afterFirstFactor(
    person: PersonRecord,
    amr: AuthMethod[],
    meta: Meta,
  ): Promise<LoginOutcome> {
    const mfa = await this.regions.call<
      | { status: 'ok'; amr: AuthMethod[] }
      | { status: 'mfa_required'; mfaToken: string; methods: MfaMethod[] }
    >(person.homeRegion, 'POST', '/internal/v1/auth/mfa/begin', { personId: person.personId, amr });
    if (mfa.status === 'mfa_required')
      return {
        status: 'mfa_required',
        mfaToken: `${person.homeRegion}.${mfa.mfaToken}`,
        methods: mfa.methods,
      };
    return this.signIn(person, mfa.amr, meta);
  }

  private async signIn(person: PersonRecord, amr: AuthMethod[], meta: Meta): Promise<LoginOutcome> {
    const token = generateToken();
    const session = await createEdgeSession(this.db, {
      personId: person.personId,
      tokenHash: hashToken(token),
      amr,
      ttlSeconds: this.env.EDGE_SESSION_TTL_DAYS * 86_400,
      userAgent: meta.userAgent?.slice(0, 500) ?? null,
      ip: meta.ip,
    });
    return {
      status: 'signed_in',
      token,
      expiresAt: session.expiresAt,
      personId: person.personId,
      regions: person.regions,
    };
  }
}
