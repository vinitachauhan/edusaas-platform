import { createHmac } from 'node:crypto';
import * as client from 'openid-client';

/**
 * Google and Microsoft sign-in (ADR 0004) for tenant users (at the auth edge)
 * and platform staff (at the control plane): authorization code flow with PKCE,
 * state and nonce, on openid-client. It only signs in existing accounts, by
 * verified email; callers decide what happens next (the second factor still applies).
 */
export const SSO_PROVIDERS = ['google', 'microsoft'] as const;
export type SsoProvider = (typeof SSO_PROVIDERS)[number];

export interface SsoProviderConfig {
  provider: SsoProvider;
  /** Discovery base, for example https://accounts.google.com or https://login.microsoftonline.com/organizations/v2.0 */
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Local tests only: allow an http:// issuer. */
  allowHttp?: boolean;
}

export const DEFAULT_ISSUERS: Record<SsoProvider, string> = {
  google: 'https://accounts.google.com',
  // Work and school accounts of any Entra tenant; openid-client checks each token's issuer against its tid.
  microsoft: 'https://login.microsoftonline.com/organizations/v2.0',
};

/** Kept between the redirect and the callback (server side, never in the browser). */
export interface SsoPending {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface SsoIdentity {
  provider: SsoProvider;
  subject: string;
  email: string;
  name: string | null;
}

export class SsoError extends Error {}

export class SsoClient {
  private constructor(
    readonly provider: SsoProvider,
    private readonly config: client.Configuration,
    private readonly redirectUri: string,
  ) {}

  static async discover(cfg: SsoProviderConfig): Promise<SsoClient> {
    const config = await client.discovery(
      new URL(cfg.issuer),
      cfg.clientId,
      {
        client_secret: cfg.clientSecret,
        redirect_uris: [cfg.redirectUri],
        response_types: ['code'],
      },
      client.ClientSecretPost(cfg.clientSecret),
      cfg.allowHttp ? { execute: [client.allowInsecureRequests] } : undefined,
    );
    return new SsoClient(cfg.provider, config, cfg.redirectUri);
  }

  async start(): Promise<{ url: string; pending: SsoPending }> {
    const pending: SsoPending = {
      state: client.randomState(),
      nonce: client.randomNonce(),
      codeVerifier: client.randomPKCECodeVerifier(),
    };
    const url = client.buildAuthorizationUrl(this.config, {
      redirect_uri: this.redirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(pending.codeVerifier),
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return { url: url.toString(), pending };
  }

  /** `callbackUrl` is the full URL the provider redirected to (with code and state). */
  async finish(callbackUrl: URL, pending: SsoPending): Promise<SsoIdentity> {
    let tokens;
    try {
      tokens = await client.authorizationCodeGrant(this.config, callbackUrl, {
        expectedState: pending.state,
        expectedNonce: pending.nonce,
        pkceCodeVerifier: pending.codeVerifier,
        idTokenExpected: true,
      });
    } catch (e) {
      throw new SsoError(`Sign-in with ${this.provider} failed: ${(e as Error).message}`);
    }
    const claims = tokens.claims();
    if (!claims?.sub) throw new SsoError('The provider returned no identity');
    const email = extractEmail(this.provider, claims as Record<string, unknown>);
    if (!email) throw new SsoError(`Your ${this.provider} account has no verified email address`);
    return {
      provider: this.provider,
      subject: claims.sub,
      email,
      name: typeof claims.name === 'string' ? claims.name : null,
    };
  }
}

/**
 * Google: `email` with `email_verified: true`.
 * Microsoft (work/school accounts): `email`, or `preferred_username` when it is an
 * email; Entra does not send email_verified, but organisation accounts are
 * managed by the organisation's administrators.
 */
export function extractEmail(
  provider: SsoProvider,
  claims: Record<string, unknown>,
): string | null {
  const looksLikeEmail = (v: unknown): v is string =>
    typeof v === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  if (provider === 'google')
    return claims.email_verified === true && looksLikeEmail(claims.email)
      ? claims.email.toLowerCase()
      : null;
  if (claims.email_verified === false) return null;
  if (looksLikeEmail(claims.email)) return claims.email.toLowerCase();
  if (looksLikeEmail(claims.preferred_username)) return claims.preferred_username.toLowerCase();
  return null;
}

/**
 * The configured providers. Discovery runs on first use and is cached, so a
 * provider outage never stops the service from starting; a failed discovery is
 * retried on the next sign-in.
 */
export class SsoRegistry {
  private readonly configs = new Map<SsoProvider, SsoProviderConfig>();
  private readonly clients = new Map<SsoProvider, Promise<SsoClient>>();

  constructor(configs: Array<SsoProviderConfig | null | undefined>) {
    for (const c of configs) if (c) this.configs.set(c.provider, c);
  }

  /** Providers with credentials configured; sign-in screens show only these. */
  enabled(): SsoProvider[] {
    return SSO_PROVIDERS.filter((p) => this.configs.has(p));
  }

  async get(provider: SsoProvider): Promise<SsoClient | null> {
    const cfg = this.configs.get(provider);
    if (!cfg) return null;
    let c = this.clients.get(provider);
    if (!c) {
      c = SsoClient.discover(cfg);
      this.clients.set(provider, c);
      c.catch(() => this.clients.delete(provider));
    }
    return c;
  }
}

/** Reads <PREFIX>_<PROVIDER>_CLIENT_ID/_SECRET(/_ISSUER) style settings into provider configs. */
export function ssoConfigsFrom(
  values: Partial<
    Record<SsoProvider, { clientId?: string; clientSecret?: string; issuer?: string }>
  >,
  redirectUri: (provider: SsoProvider) => string,
  allowHttp = false,
): SsoProviderConfig[] {
  const out: SsoProviderConfig[] = [];
  for (const provider of SSO_PROVIDERS) {
    const v = values[provider];
    if (!v?.clientId || !v.clientSecret) continue;
    out.push({
      provider,
      issuer: v.issuer ?? DEFAULT_ISSUERS[provider],
      clientId: v.clientId,
      clientSecret: v.clientSecret,
      redirectUri: redirectUri(provider),
      allowHttp,
    });
  }
  return out;
}

/** Stored instead of the provider's subject id, keyed with the identifier pepper (D5: no raw ids in the directory). */
export function ssoSubjectHmac(pepper: string, provider: SsoProvider, subject: string): string {
  return createHmac('sha256', pepper).update(`sso:${provider}:${subject}`).digest('hex');
}
