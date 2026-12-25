import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { parse, uuid } from '@edusaas/http';
import {
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
  SSO_PROVIDERS,
  type SsoProvider,
  type SsoRegistry,
} from '@edusaas/identity';
import { PlatformAudit } from '../audit/platform-audit.service';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { EnrollmentAllowed, Public, Staff } from '../infra/decorators';
import { STAFF_COOKIE, type StaffContext, type StaffRequest } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb, SSO_REGISTRY } from '../infra/tokens';
import { type Meta, type SignInOutcome, StaffAuthService } from './staff-auth.service';
import { StaffMfa } from './staff-mfa.service';
import { StaffSessions } from './staff-sessions.service';

const mfaToken = z.string().min(20).max(200);
const inviteToken = z.string().min(20).max(200);
const provider = z.enum(SSO_PROVIDERS);
const passkeyResponse = z
  .object({
    id: z.string().min(1).max(1024),
    rawId: z.string().min(1).max(1024),
    type: z.literal('public-key'),
    response: z.record(z.string(), z.unknown()),
  })
  .passthrough();

@Controller('v1/auth')
export class StaffAuthController {
  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(SSO_REGISTRY) private readonly sso: SsoRegistry,
    private readonly auth: StaffAuthService,
    private readonly mfa: StaffMfa,
    private readonly sessions: StaffSessions,
    private readonly audit: PlatformAudit,
  ) {}

  private meta(req: StaffRequest): Meta {
    return { ip: req.ip ?? null, userAgent: req.header('user-agent')?.slice(0, 500) ?? null };
  }

  private respond(outcome: SignInOutcome, res: Response) {
    if (outcome.status === 'mfa_required') return outcome;
    res.cookie(STAFF_COOKIE, outcome.token, {
      httpOnly: true,
      secure: this.env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/',
      expires: outcome.expiresAt,
    });
    return { status: outcome.status, expiresAt: outcome.expiresAt };
  }

  @Public()
  @Get('providers')
  providers() {
    return { providers: this.sso.enabled() };
  }

  @Public()
  @Post('login/password')
  @HttpCode(200)
  async password(
    @Body() body: unknown,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(
      z.object({ email: z.string().min(3).max(254), password: z.string().min(1).max(200) }),
      body,
    );
    return this.respond(await this.auth.password(b.email, b.password, this.meta(req)), res);
  }

  @Public()
  @Post('login/mfa/passkey/options')
  @HttpCode(200)
  passkeyOptions(@Body() body: unknown, @Req() req: StaffRequest) {
    return this.auth.passkeyOptions(parse(z.object({ mfaToken }), body).mfaToken, this.meta(req));
  }

  @Public()
  @Post('login/mfa')
  @HttpCode(200)
  async verifyMfa(
    @Body() body: unknown,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(
      z.union([
        z.object({ mfaToken, code: z.string().min(6).max(20) }),
        z.object({ mfaToken, passkey: passkeyResponse }),
      ]),
      body,
    );
    const proof =
      'code' in b
        ? { code: b.code }
        : { passkey: b.passkey as unknown as AuthenticationResponseJSON };
    return this.respond(await this.auth.verifyMfa(b.mfaToken, proof, this.meta(req)), res);
  }

  /** Token in the body, not the URL, so it stays out of logs. */
  @Public()
  @Post('invite/inspect')
  @HttpCode(200)
  inspectInvite(@Body() body: unknown) {
    return this.auth.inspectInvite(parse(z.object({ token: inviteToken }), body).token);
  }

  @Public()
  @Post('invite/accept')
  @HttpCode(200)
  async acceptInvite(
    @Body() body: unknown,
    @Req() req: StaffRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(z.object({ token: inviteToken, password: z.string().max(200) }), body);
    return this.respond(await this.auth.acceptInvite(b.token, b.password, this.meta(req)), res);
  }

  /** Returns the provider URL; the console navigates to it. */
  @Public()
  @Post('sso/:provider/start')
  @HttpCode(200)
  async ssoStart(@Param('provider') p: string, @Body() body: unknown) {
    const b = parse(z.object({ inviteToken: inviteToken.optional() }), body ?? {});
    return { url: await this.auth.ssoStart(parse(provider, p), b.inviteToken ?? null) };
  }

  @Public()
  @Get('sso/:provider/callback')
  async ssoCallback(
    @Param('provider') p: string,
    @Query('state') state: string | undefined,
    @Req() req: StaffRequest,
    @Res() res: Response,
  ) {
    const to = (
      path: string,
      query: Record<string, string> = {},
      fragment?: Record<string, string>,
    ) => {
      const url = new URL(path, this.env.ADMIN_APP_URL);
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
      if (fragment) url.hash = new URLSearchParams(fragment).toString();
      res.redirect(302, url.toString());
    };
    if (!(SSO_PROVIDERS as readonly string[]).includes(p) || !state || state.length > 200)
      return to('/sign-in', { sso_error: 'sso_failed' });
    const outcome = await this.auth.ssoCallback(
      p as SsoProvider,
      state,
      new URL(req.originalUrl, this.env.CONTROL_PLANE_PUBLIC_URL),
      this.meta(req),
    );
    if (outcome.status === 'error') return to('/sign-in', { sso_error: outcome.code });
    if (outcome.status === 'mfa_required')
      return to('/sign-in', {}, { mfa: outcome.mfaToken, methods: outcome.methods.join(',') });
    this.respond(outcome, res);
    return to(outcome.status === 'enrollment_required' ? '/enroll' : '/');
  }

  @EnrollmentAllowed()
  @Post('logout')
  @HttpCode(204)
  async logout(@Staff() s: StaffContext, @Res({ passthrough: true }) res: Response) {
    await this.sessions.revoke(s.sessionId);
    res.clearCookie(STAFF_COOKIE, { path: '/' });
  }

  // ─── The signed-in staff member ──────────────────────────────────────────

  @EnrollmentAllowed()
  @Get('me')
  async me(@Staff() s: StaffContext) {
    const roles = await this.db
      .selectFrom('platform.staff_role as sr')
      .innerJoin('platform.role as r', 'r.id', 'sr.role_id')
      .select(['r.id', 'r.name', 'r.template_key'])
      .where('sr.staff_id', '=', s.staffId)
      .execute();
    const methods = await this.mfa.methods(s.staffId);
    return {
      id: s.staffId,
      email: s.email,
      displayName: s.displayName,
      status: s.status,
      roles: roles.map((r) => ({ id: r.id, name: r.name, templateKey: r.template_key })),
      permissions: [...s.permissions].sort(),
      mfa: {
        satisfiedThisSession: s.mfa,
        methods,
        passkeys: await this.mfa.listPasskeys(s.staffId),
        recoveryCodesLeft: await this.mfa.recoveryCodesLeft(s.staffId),
      },
      environment: this.env.APP_ENV,
    };
  }

  /** The first factor enrolled activates an invited account and completes this session. */
  private async enrolled(s: StaffContext, method: 'totp' | 'webauthn', what: string) {
    await this.sessions.addMethod(s.sessionId, method);
    if (s.status === 'invited') {
      await this.db
        .updateTable('platform.staff')
        .set({ status: 'active', updated_at: new Date() })
        .where('id', '=', s.staffId)
        .where('status', '=', 'invited')
        .execute();
      await this.audit.record(s, {
        action: 'staff.activated',
        target: { type: 'staff', id: s.staffId },
      });
    }
    await this.audit.record(s, {
      action: 'staff.mfa_added',
      target: { type: 'staff', id: s.staffId },
      metadata: { factor: what },
    });
  }

  @EnrollmentAllowed()
  @Post('mfa/totp/setup')
  @HttpCode(200)
  totpSetup(@Staff() s: StaffContext) {
    return this.mfa.totpSetup(s.staffId, s.email);
  }

  @EnrollmentAllowed()
  @Post('mfa/totp/confirm')
  @HttpCode(204)
  async totpConfirm(@Staff() s: StaffContext, @Body() body: unknown) {
    await this.mfa.totpConfirm(
      s.staffId,
      parse(z.object({ code: z.string().regex(/^\d{6}$/) }), body).code,
    );
    await this.enrolled(s, 'totp', 'totp');
  }

  @Delete('mfa/totp')
  @HttpCode(204)
  async totpRemove(@Staff() s: StaffContext) {
    await this.mfa.removeTotp(s.staffId);
    await this.audit.record(s, {
      action: 'staff.mfa_removed',
      target: { type: 'staff', id: s.staffId },
      metadata: { factor: 'totp' },
    });
  }

  @EnrollmentAllowed()
  @Post('mfa/passkeys/options')
  @HttpCode(200)
  passkeyRegistrationOptions(@Staff() s: StaffContext) {
    return this.mfa.passkeyRegistrationOptions(s.staffId, s.email, s.displayName);
  }

  @EnrollmentAllowed()
  @Post('mfa/passkeys')
  async addPasskey(@Staff() s: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        name: z.string().trim().min(1).max(60),
        response: z.record(z.string(), z.unknown()),
      }),
      body,
    );
    const key = await this.mfa.addPasskey(
      s.staffId,
      b.response as unknown as RegistrationResponseJSON,
      b.name,
    );
    await this.enrolled(s, 'webauthn', 'passkey');
    return key;
  }

  @Delete('mfa/passkeys/:id')
  @HttpCode(204)
  async removePasskey(@Staff() s: StaffContext, @Param('id') id: string) {
    const name = await this.mfa.removePasskey(s.staffId, parse(uuid, id));
    await this.audit.record(s, {
      action: 'staff.mfa_removed',
      target: { type: 'staff', id: s.staffId },
      metadata: { factor: 'passkey', name },
    });
  }

  @Post('mfa/recovery-codes')
  async recoveryCodes(@Staff() s: StaffContext) {
    const codes = await this.mfa.generateRecoveryCodes(s.staffId);
    await this.audit.record(s, {
      action: 'staff.recovery_codes_generated',
      target: { type: 'staff', id: s.staffId },
    });
    return { codes };
  }
}
