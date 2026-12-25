import { randomUUID } from 'node:crypto';
import {
  exportPKCS8,
  exportSPKI,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type CryptoKey,
} from 'jose';

/**
 * Identity assertion: a short-lived token the global auth edge signs after a
 * successful login, which one regional API exchanges for a regional session.
 * It carries only the person id (no PII), so it can cross regions (D4).
 */
export const ASSERTION_ISSUER = 'edusaas-auth-edge';
export const ASSERTION_ALG = 'EdDSA';
export const ASSERTION_TTL_SECONDS = 60;

/** First factors: pwd, otp, sso. Second factors: totp, webauthn (passkey), recovery (one-use code). */
export const AUTH_METHODS = ['pwd', 'otp', 'sso', 'totp', 'webauthn', 'recovery'] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];
export const SECOND_FACTORS: readonly AuthMethod[] = ['totp', 'webauthn', 'recovery'];
/** True if the sign-in included a second factor. */
export const hasSecondFactor = (amr: readonly string[]) =>
  amr.some((m) => (SECOND_FACTORS as readonly string[]).includes(m));

export interface AssertionClaims {
  personId: string;
  region: string;
  /** How the person authenticated, for example ['pwd', 'totp']. */
  amr: AuthMethod[];
  /** Unique id; regions reject replays. */
  jti: string;
}

export function assertionAudience(region: string): string {
  return `region:${region}`;
}

export class AssertionSigner {
  private constructor(private readonly key: CryptoKey) {}

  static async fromPem(privateKeyPem: string): Promise<AssertionSigner> {
    return new AssertionSigner(await importPKCS8(privateKeyPem, ASSERTION_ALG));
  }

  async sign(personId: string, region: string, amr: AuthMethod[]): Promise<string> {
    return new SignJWT({ amr })
      .setProtectedHeader({ alg: ASSERTION_ALG })
      .setIssuer(ASSERTION_ISSUER)
      .setAudience(assertionAudience(region))
      .setSubject(personId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${ASSERTION_TTL_SECONDS}s`)
      .sign(this.key);
  }
}

export class AssertionVerifier {
  private constructor(
    private readonly key: CryptoKey,
    private readonly region: string,
  ) {}

  static async fromPem(publicKeyPem: string, region: string): Promise<AssertionVerifier> {
    return new AssertionVerifier(await importSPKI(publicKeyPem, ASSERTION_ALG), region);
  }

  /** Throws if the signature, issuer, audience or expiry is wrong. */
  async verify(token: string): Promise<AssertionClaims> {
    const { payload } = await jwtVerify(token, this.key, {
      issuer: ASSERTION_ISSUER,
      audience: assertionAudience(this.region),
      algorithms: [ASSERTION_ALG],
      maxTokenAge: `${ASSERTION_TTL_SECONDS + 5}s`,
    });
    if (!payload.sub || !payload.jti || !Array.isArray(payload.amr))
      throw new Error('Malformed assertion');
    return {
      personId: payload.sub,
      region: this.region,
      amr: payload.amr as AuthMethod[],
      jti: payload.jti,
    };
  }
}

/** For local development and tests. Production keys come from the secrets manager. */
export async function generateAssertionKeyPair(): Promise<{
  privateKeyPem: string;
  publicKeyPem: string;
}> {
  const { privateKey, publicKey } = await generateKeyPair(ASSERTION_ALG, {
    crv: 'Ed25519',
    extractable: true,
  });
  return {
    privateKeyPem: await exportPKCS8(privateKey),
    publicKeyPem: await exportSPKI(publicKey),
  };
}

// ─── Impersonation (ADR 0004) ───────────────────────────────────────────────
// Signed by the control plane with its own key and issuer, so the auth edge's
// key can never start an impersonation, and a sign-in assertion can never be
// used as one.

export const CONTROL_ISSUER = 'edusaas-control-plane';
const IMPERSONATION_KIND = 'impersonation';

export interface ImpersonationClaims {
  impersonationId: string;
  /** The tenant user being impersonated. */
  personId: string;
  tenantId: string;
  staffId: string;
  staffName: string;
  ticketRef: string;
  /** Shown to the tenant's admins in their audit log. */
  reason: string;
  /** Hard end of the session. */
  endsAt: Date;
}

export class ImpersonationSigner {
  private constructor(private readonly key: CryptoKey) {}

  static async fromPem(privateKeyPem: string): Promise<ImpersonationSigner> {
    return new ImpersonationSigner(await importPKCS8(privateKeyPem, ASSERTION_ALG));
  }

  async sign(region: string, c: ImpersonationClaims): Promise<string> {
    return new SignJWT({
      kind: IMPERSONATION_KIND,
      imp: c.impersonationId,
      tid: c.tenantId,
      staff: c.staffId,
      staff_name: c.staffName,
      ticket: c.ticketRef,
      reason: c.reason,
      ends_at: Math.floor(c.endsAt.getTime() / 1000),
    })
      .setProtectedHeader({ alg: ASSERTION_ALG })
      .setIssuer(CONTROL_ISSUER)
      .setAudience(assertionAudience(region))
      .setSubject(c.personId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${ASSERTION_TTL_SECONDS}s`)
      .sign(this.key);
  }
}

export class ImpersonationVerifier {
  private constructor(
    private readonly key: CryptoKey,
    private readonly region: string,
  ) {}

  static async fromPem(publicKeyPem: string, region: string): Promise<ImpersonationVerifier> {
    return new ImpersonationVerifier(await importSPKI(publicKeyPem, ASSERTION_ALG), region);
  }

  async verify(token: string): Promise<ImpersonationClaims & { jti: string }> {
    const { payload } = await jwtVerify(token, this.key, {
      issuer: CONTROL_ISSUER,
      audience: assertionAudience(this.region),
      algorithms: [ASSERTION_ALG],
      maxTokenAge: `${ASSERTION_TTL_SECONDS + 5}s`,
    });
    const p = payload as Record<string, unknown>;
    const str = (k: string) => (typeof p[k] === 'string' && p[k] ? (p[k] as string) : null);
    const endsAt = typeof p.ends_at === 'number' ? new Date(p.ends_at * 1000) : null;
    if (p.kind !== IMPERSONATION_KIND || !payload.sub || !payload.jti || !endsAt)
      throw new Error('Malformed impersonation assertion');
    const [imp, tid, staff, staffName, ticket, reason] = [
      str('imp'),
      str('tid'),
      str('staff'),
      str('staff_name'),
      str('ticket'),
      str('reason'),
    ];
    if (!imp || !tid || !staff || !staffName || !ticket || !reason)
      throw new Error('Malformed impersonation assertion');
    return {
      impersonationId: imp,
      personId: payload.sub,
      tenantId: tid,
      staffId: staff,
      staffName,
      ticketRef: ticket,
      reason,
      endsAt,
      jti: payload.jti,
    };
  }
}
