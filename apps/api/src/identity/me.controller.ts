import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AppError, badRequest, conflict } from '../common/errors';
import { Ctx, requireSession, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { NotDuringImpersonation, NoTenant } from '../authz/decorators';
import { API_ENV, type ApiEnv } from '../env';
import { AUTH_DB, type RegionDb } from '../infra/database';
import type { RegistrationResponseJSON } from '@edusaas/identity';
import { LoginService } from './login.service';
import { MfaService } from './mfa.service';
import { hashPassword, passwordProblem, verifyPassword } from './passwords';
import { recordSecurityEvent } from './security-events';
import { SessionsService } from './sessions.service';
import { decryptSecret, encryptSecret, newTotpSecret, totpUri, verifyTotp } from './totp';

const passkeyName = z.string().trim().min(1).max(60);

const RECENT_OTP_LOGIN_MS = 15 * 60 * 1000;

/** The signed-in person's own account, in this region. */
@NoTenant()
@Controller('v1/me')
export class MeController {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    private readonly sessions: SessionsService,
    private readonly login: LoginService,
    private readonly mfa: MfaService,
  ) {}

  @Get()
  async me(@Ctx() ctx: RequestContext) {
    const s = requireSession(ctx);
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['id', 'display_name', 'email', 'phone', 'is_home_region', 'password_hash'])
      .where('id', '=', s.userId)
      .executeTakeFirstOrThrow();
    const factor = await this.authDb
      .selectFrom('identity.mfa_factor')
      .select('confirmed_at')
      .where('user_id', '=', s.userId)
      .executeTakeFirst();
    const methods = await this.mfa.methods(s.userId);
    return {
      id: user.id,
      displayName: user.display_name,
      email: user.email,
      phone: user.phone,
      region: this.env.REGION,
      isHomeRegion: user.is_home_region,
      hasPassword: !!user.password_hash,
      mfa: {
        enrolled: methods.length > 0,
        totp: !!factor?.confirmed_at,
        methods,
        passkeys: methods.includes('passkey') ? (await this.mfa.listPasskeys(s.userId)).length : 0,
        recoveryCodesLeft: await this.mfa.recoveryCodesLeft(s.userId),
        satisfiedThisSession: s.mfaSatisfied,
      },
      impersonation: s.impersonation
        ? {
            staffName: s.impersonation.staffName,
            ticketRef: s.impersonation.ticketRef,
            endsAt: s.impersonation.endsAt,
          }
        : null,
      memberships: await this.login.membershipsOf(s.personId),
    };
  }

  @Get('sessions')
  sessionsList(@Ctx() ctx: RequestContext) {
    const s = requireSession(ctx);
    return this.sessions.list(s.userId, s.sessionId);
  }

  @Delete('sessions/:id')
  @NotDuringImpersonation()
  @HttpCode(204)
  async revoke(@Param('id') id: string, @Ctx() ctx: RequestContext) {
    await this.sessions.revoke(requireSession(ctx).userId, parse(uuid, id), ctx);
  }

  @Get('security-events')
  async securityEvents(@Ctx() ctx: RequestContext) {
    return this.authDb
      .selectFrom('identity.security_event')
      .select(['event', 'ip', 'user_agent', 'occurred_at'])
      .where('user_id', '=', requireSession(ctx).userId)
      .orderBy('occurred_at', 'desc')
      .limit(50)
      .execute();
  }

  private requireHome(ctx: RequestContext) {
    const s = requireSession(ctx);
    if (!s.isHomeRegion)
      throw new AppError(
        409,
        'not_home_region',
        'Manage your password and two-step verification in your home region',
      );
    return s;
  }

  /** Set a first password (right after an OTP sign-in) or change it (with the current one). */
  @Post('password')
  @NotDuringImpersonation()
  @HttpCode(204)
  async setPassword(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    const b = parse(
      z.object({
        currentPassword: z.string().max(200).optional(),
        newPassword: z.string().max(200),
      }),
      body,
    );
    const problem = passwordProblem(b.newPassword);
    if (problem) throw badRequest('weak_password', problem);
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select('password_hash')
      .where('id', '=', s.userId)
      .executeTakeFirstOrThrow();
    if (user.password_hash) {
      if (!b.currentPassword || !(await verifyPassword(user.password_hash, b.currentPassword))) {
        throw new AppError(401, 'invalid_credentials', 'Your current password is not correct');
      }
    } else {
      const recent =
        Date.now() - (await this.sessions.sessionCreatedAt(s.sessionId)).getTime() <
        RECENT_OTP_LOGIN_MS;
      if (!s.amr.includes('otp') || !recent)
        throw new AppError(403, 'reauth_required', 'Sign in with a one-time code first');
    }
    await this.authDb
      .updateTable('identity.user_account')
      .set({ password_hash: await hashPassword(b.newPassword), updated_at: new Date() })
      .where('id', '=', s.userId)
      .execute();
    await this.sessions.revokeOthers(s.userId, s.sessionId);
    await recordSecurityEvent(this.authDb, {
      userId: s.userId,
      event: 'password.changed',
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
  }

  @Post('mfa/totp/setup')
  @NotDuringImpersonation()
  async totpSetup(@Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    const existing = await this.authDb
      .selectFrom('identity.mfa_factor')
      .select('confirmed_at')
      .where('user_id', '=', s.userId)
      .executeTakeFirst();
    if (existing?.confirmed_at)
      throw conflict('mfa_already_enrolled', 'Two-step verification is already set up');
    const secret = newTotpSecret();
    const encrypted = encryptSecret(this.env.MFA_ENCRYPTION_KEY, secret);
    await this.authDb
      .insertInto('identity.mfa_factor')
      .values({ user_id: s.userId, kind: 'totp', secret_encrypted: encrypted })
      .onConflict((oc) =>
        oc
          .columns(['user_id', 'kind'])
          .doUpdateSet({ secret_encrypted: encrypted, confirmed_at: null, last_used_step: null }),
      )
      .execute();
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select(['email', 'phone'])
      .where('id', '=', s.userId)
      .executeTakeFirstOrThrow();
    return { secret, otpauthUrl: totpUri(secret, user.email ?? user.phone ?? 'account') };
  }

  @Post('mfa/totp/confirm')
  @NotDuringImpersonation()
  @HttpCode(204)
  async totpConfirm(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    const { code } = parse(z.object({ code: z.string() }), body);
    const factor = await this.authDb
      .selectFrom('identity.mfa_factor')
      .select(['id', 'secret_encrypted', 'confirmed_at'])
      .where('user_id', '=', s.userId)
      .executeTakeFirst();
    if (!factor || factor.confirmed_at)
      throw conflict('no_pending_mfa', 'Start two-step verification setup first');
    const step = verifyTotp(
      decryptSecret(this.env.MFA_ENCRYPTION_KEY, factor.secret_encrypted),
      code,
      null,
    );
    if (step === null)
      throw badRequest('invalid_code', 'That code is not correct. Check your authenticator app.');
    await this.authDb
      .updateTable('identity.mfa_factor')
      .set({ confirmed_at: new Date(), last_used_step: step })
      .where('id', '=', factor.id)
      .execute();
    await this.sessions.markMfaVerified(s.sessionId, 'totp');
    await recordSecurityEvent(this.authDb, {
      userId: s.userId,
      event: 'mfa.enrolled',
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    });
  }

  // ─── Passkeys and recovery codes (ADR 0004) ──────────────────────────────

  @Get('mfa/passkeys')
  passkeys(@Ctx() ctx: RequestContext) {
    return this.mfa.listPasskeys(this.requireHome(ctx).userId);
  }

  @Post('mfa/passkeys/options')
  @NotDuringImpersonation()
  @HttpCode(200)
  passkeyOptions(@Ctx() ctx: RequestContext) {
    return this.mfa.passkeyRegistrationOptions(this.requireHome(ctx).userId);
  }

  /** Adding a passkey counts as a second factor for this session, like confirming TOTP. */
  @Post('mfa/passkeys')
  @NotDuringImpersonation()
  async addPasskey(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    const b = parse(
      z.object({ name: passkeyName, response: z.record(z.string(), z.unknown()) }),
      body,
    );
    const key = await this.mfa.addPasskey(
      s.userId,
      b.response as unknown as RegistrationResponseJSON,
      b.name,
      ctx,
    );
    await this.sessions.markMfaVerified(s.sessionId, 'webauthn');
    return key;
  }

  @Delete('mfa/passkeys/:id')
  @NotDuringImpersonation()
  @HttpCode(204)
  async removePasskey(@Param('id') id: string, @Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    if (!s.mfaSatisfied)
      throw new AppError(403, 'mfa_required', 'Verify with your second factor first');
    await this.mfa.removePasskey(s.userId, parse(uuid, id), ctx);
  }

  /** Shown once. Replaces any earlier set. */
  @Post('mfa/recovery-codes')
  @NotDuringImpersonation()
  async recoveryCodes(@Ctx() ctx: RequestContext) {
    const s = this.requireHome(ctx);
    if (!s.mfaSatisfied)
      throw new AppError(403, 'mfa_required', 'Verify with your second factor first');
    return { codes: await this.mfa.generateRecoveryCodes(s.userId, ctx) };
  }
}
