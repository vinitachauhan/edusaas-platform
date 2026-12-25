import { Body, Controller, HttpCode, Inject, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { tooManyRequests } from '../common/errors';
import { Ctx, requireSession, type RequestContext } from '../common/request-context';
import { parse } from '../common/validation';
import { NoTenant, Public } from '../authz/decorators';
import { API_ENV, type ApiEnv } from '../env';
import { RATE_LIMITER, type RateLimiter } from '../infra/rate-limiter';
import { LoginService } from './login.service';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { ImpersonationService } from './impersonation.service';
import { sessionCookieName, SessionsService } from './sessions.service';

@Controller('v1/auth')
export class AuthController {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    private readonly sessions: SessionsService,
    private readonly login: LoginService,
    private readonly impersonation: ImpersonationService,
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
  ) {}

  private setCookie(res: Response, token: string, expires: Date) {
    res.cookie(sessionCookieName(this.env.REGION), token, {
      httpOnly: true,
      secure: this.env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/',
      expires,
    });
  }

  /** Exchanges an assertion from the auth edge for a session in this region. */
  @Public()
  @Post('session')
  async exchange(
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { assertion } = parse(z.object({ assertion: z.string().min(20).max(4000) }), body);
    const rl = await this.limiter.hit(`exchange:ip:${ctx.ip ?? 'unknown'}`, 30, 60);
    if (!rl.allowed) throw tooManyRequests(rl.retryAfterSeconds);

    const s = await this.sessions.createFromAssertion(assertion, ctx);
    this.setCookie(res, s.token, s.expiresAt);
    const person = await this.sessions.authenticate(s.token, false);
    return {
      token: s.token,
      expiresAt: s.expiresAt,
      user: s.user,
      region: this.env.REGION,
      memberships: person ? await this.login.membershipsOf(person.personId) : [],
    };
  }

  /**
   * Starts an approved impersonation (ADR 0004): exchanges the control plane's
   * one-use assertion for a session limited to one tenant, ending at its time limit.
   */
  @Public()
  @Post('impersonation')
  async impersonate(
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { assertion } = parse(z.object({ assertion: z.string().min(20).max(4000) }), body);
    const rl = await this.limiter.hit(`exchange:ip:${ctx.ip ?? 'unknown'}`, 30, 60);
    if (!rl.allowed) throw tooManyRequests(rl.retryAfterSeconds);
    const s = await this.impersonation.start(assertion, ctx);
    this.setCookie(res, s.token, s.expiresAt);
    return {
      token: s.token,
      expiresAt: s.expiresAt,
      tenantId: s.tenantId,
      user: s.user,
      region: this.env.REGION,
    };
  }

  @NoTenant()
  @Post('logout')
  @HttpCode(204)
  async logout(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    const s = requireSession(ctx);
    if (s.impersonation) {
      // Signing out of an impersonation ends it: audited here, and the console is told.
      const reason = 'Ended by the staff member';
      await this.impersonation.end(s.impersonation.id, { name: s.impersonation.staffName, reason });
      await this.controlPlane.impersonationEnded(s.impersonation.id, reason);
    } else {
      await this.sessions.revoke(s.userId, s.sessionId, ctx);
    }
    res.clearCookie(sessionCookieName(this.env.REGION), { path: '/' });
  }
}
