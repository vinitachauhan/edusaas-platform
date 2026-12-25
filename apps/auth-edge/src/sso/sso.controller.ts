import { Controller, Get, Inject, Param, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { resolveSsoPerson, saveSsoState, takeSsoState } from '@edusaas/directory';
import { AppError } from '@edusaas/http';
import {
  hashToken,
  identifierHmac,
  SSO_PROVIDERS,
  SsoError,
  type SsoProvider,
  type SsoRegistry,
  ssoSubjectHmac,
} from '@edusaas/identity';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { Public } from '../infra/decorators';
import { EDGE_COOKIE, type EdgeRequest } from '../infra/edge.guard';
import { GLOBAL_DB, type GlobalDb, SSO_REGISTRY } from '../infra/tokens';
import { EdgeLoginService } from '../login/login.service';

const STATE_TTL_SECONDS = 10 * 60;

/**
 * Google/Microsoft sign-in for tenant users (ADR 0004). Signs in existing
 * accounts only, matched by verified email and then pinned to the provider's
 * subject. SSO replaces the password; a second factor, when set up, is still
 * asked for. The browser always ends up back in the web app.
 */
@Public()
@Controller('v1/sso')
export class SsoController {
  constructor(
    @Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv,
    @Inject(GLOBAL_DB) private readonly db: GlobalDb,
    @Inject(SSO_REGISTRY) private readonly sso: SsoRegistry,
    private readonly login: EdgeLoginService,
  ) {}

  /** Which buttons the sign-in screen shows. */
  @Get('providers')
  providers() {
    return { providers: this.sso.enabled() };
  }

  @Get(':provider/start')
  async start(
    @Param('provider') provider: string,
    @Query('returnTo') returnTo: string | undefined,
    @Res() res: Response,
  ) {
    const client = await this.client(provider);
    const { url, pending } = await client.start();
    await saveSsoState(
      this.db,
      hashToken(pending.state),
      {
        provider: client.provider,
        nonce: pending.nonce,
        codeVerifier: pending.codeVerifier,
        returnTo: safeReturnTo(returnTo),
      },
      STATE_TTL_SECONDS,
    );
    res.redirect(302, url);
  }

  @Get(':provider/callback')
  async callback(
    @Param('provider') provider: string,
    @Query('state') state: string | undefined,
    @Req() req: EdgeRequest,
    @Res() res: Response,
  ) {
    const fail = (code: string) => this.toWeb(res, '/sign-in', { sso_error: code });
    if (!state || state.length > 200) return fail('sso_failed');
    const saved = await takeSsoState(this.db, hashToken(state));
    if (!saved || saved.provider !== provider) return fail('sso_expired');
    const client = await this.client(provider);
    let identity;
    try {
      const callbackUrl = new URL(req.originalUrl, this.env.AUTH_EDGE_PUBLIC_URL);
      identity = await client.finish(callbackUrl, {
        state,
        nonce: saved.nonce,
        codeVerifier: saved.codeVerifier,
      });
    } catch (e) {
      if (e instanceof SsoError) return fail('sso_failed');
      throw e;
    }
    const pepper = this.env.IDENTIFIER_PEPPER;
    const found = await resolveSsoPerson(
      this.db,
      identity.provider,
      ssoSubjectHmac(pepper, identity.provider, identity.subject),
      identifierHmac(pepper, { kind: 'email', value: identity.email }),
    );
    if (found.status !== 'ok')
      return fail(found.status === 'no_account' ? 'sso_no_account' : 'sso_mismatch');

    const meta = { ip: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
    const outcome = await this.login.afterFirstFactor(found.person, ['sso'], meta);
    if (outcome.status === 'mfa_required') {
      // In the fragment, so it never reaches a server log or a Referer header.
      return this.toWeb(
        res,
        '/sign-in',
        {},
        {
          mfa: outcome.mfaToken,
          methods: outcome.methods.join(','),
          returnTo: saved.returnTo ?? '',
        },
      );
    }
    res.cookie(EDGE_COOKIE, outcome.token, {
      httpOnly: true,
      secure: this.env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/',
      expires: outcome.expiresAt,
    });
    return this.toWeb(res, saved.returnTo ?? '/switch', {});
  }

  private async client(provider: string) {
    if (!(SSO_PROVIDERS as readonly string[]).includes(provider))
      throw new AppError(404, 'not_found', 'Unknown sign-in provider');
    const client = await this.sso.get(provider as SsoProvider).catch(() => {
      throw new AppError(
        503,
        'sso_unavailable',
        'That sign-in provider is not reachable right now',
      );
    });
    if (!client) throw new AppError(404, 'not_found', 'That sign-in provider is not set up');
    return client;
  }

  private toWeb(
    res: Response,
    path: string,
    query: Record<string, string>,
    fragment?: Record<string, string>,
  ) {
    const url = new URL(path, this.env.WEB_APP_URL);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    if (fragment) url.hash = new URLSearchParams(fragment).toString();
    res.redirect(302, url.toString());
  }
}

/** Only same-app paths: "/x", never "//host" or a full URL (no open redirect). */
export function safeReturnTo(v: string | undefined): string | null {
  if (!v || v.length > 300 || !v.startsWith('/') || v.startsWith('//') || v.includes('\\'))
    return null;
  return v;
}
