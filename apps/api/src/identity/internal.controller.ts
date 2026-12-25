import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, uuid } from '../common/validation';
import { Internal } from '../authz/decorators';
import { AUTH_METHODS, type AuthenticationResponseJSON } from '@edusaas/identity';
import { LoginService } from './login.service';
import { MfaService } from './mfa.service';

const amr = z.array(z.enum(AUTH_METHODS)).min(1);
const mfaToken = z.string().min(20).max(200);
/** Shape-checked here; the signature is checked by @simplewebauthn. */
const passkeyResponse = z
  .object({
    id: z.string().min(1).max(1024),
    rawId: z.string().min(1).max(1024),
    type: z.literal('public-key'),
    response: z.record(z.string(), z.unknown()),
  })
  .passthrough();
const meta = { ip: z.string().max(64).nullish(), userAgent: z.string().max(500).nullish() };

/** Called only by the auth edge (IMPLEMENTATION_PLAN D4, ADR 0003). */
@Internal()
@Controller('internal/v1')
export class InternalController {
  constructor(
    private readonly login: LoginService,
    private readonly mfa: MfaService,
  ) {}

  @Post('auth/password')
  @HttpCode(200)
  password(@Body() body: unknown) {
    const b = parse(
      z.object({ personId: uuid, password: z.string().min(1).max(200), ...meta }),
      body,
    );
    return this.login.passwordFirstFactor(b.personId, b.password, b);
  }

  @Post('auth/otp/start')
  @HttpCode(200)
  otpStart(@Body() body: unknown) {
    const b = parse(
      z.object({
        personId: uuid,
        identifier: z.object({
          kind: z.enum(['email', 'phone']),
          value: z.string().min(3).max(254),
        }),
        ...meta,
      }),
      body,
    );
    return this.login.startOtp(b.personId, b.identifier, b);
  }

  @Post('auth/otp/verify')
  @HttpCode(200)
  otpVerify(@Body() body: unknown) {
    const b = parse(
      z.object({ challengeId: uuid, code: z.string().regex(/^\d{6}$/), ...meta }),
      body,
    );
    return this.login.verifyOtp(b.challengeId, b.code, b);
  }

  @Post('auth/mfa/begin')
  @HttpCode(200)
  mfaBegin(@Body() body: unknown) {
    const b = parse(z.object({ personId: uuid, amr }), body);
    return this.mfa.begin(b.personId, b.amr);
  }

  @Post('auth/mfa/passkey/options')
  @HttpCode(200)
  mfaPasskeyOptions(@Body() body: unknown) {
    const b = parse(z.object({ mfaToken }), body);
    return this.mfa.passkeySignInOptions(b.mfaToken);
  }

  /** A 6-digit TOTP code, a recovery code, or a passkey assertion. */
  @Post('auth/mfa/verify')
  @HttpCode(200)
  mfaVerify(@Body() body: unknown) {
    const b = parse(
      z.union([
        z.object({ mfaToken, code: z.string().min(6).max(20), ...meta }),
        z.object({ mfaToken, passkey: passkeyResponse, ...meta }),
      ]),
      body,
    );
    const proof =
      'code' in b
        ? { code: b.code }
        : { passkey: b.passkey as unknown as AuthenticationResponseJSON };
    return this.mfa.verify(b.mfaToken, proof, b);
  }

  @Get('persons/:personId/memberships')
  async memberships(@Param('personId') personId: string) {
    return { memberships: await this.login.membershipsOf(parse(uuid, personId)) };
  }
}
