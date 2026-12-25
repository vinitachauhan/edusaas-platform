import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { getPerson, revokeEdgeSession } from '@edusaas/directory';
import { AppError, forbidden, parse } from '@edusaas/http';
import { type AssertionSigner, type AuthMethod, hashToken } from '@edusaas/identity';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { Public } from '../infra/decorators';
import { EDGE_COOKIE, type EdgeRequest } from '../infra/edge.guard';
import { type Region, RegionClient } from '../infra/region.client';
import { ASSERTION_SIGNER, GLOBAL_DB, type GlobalDb } from '../infra/tokens';
import { EdgeLoginService, type LoginOutcome, type Meta } from './login.service';

const mfaToken = z.string().min(20).max(300);
const identifierBody = {
  identifier: z.string().min(3).max(254),
  country: z.string().length(2).optional(),
};

@Controller('v1')
export class LoginController {
  constructor(
    @Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv,
    @Inject(GLOBAL_DB) private readonly db: GlobalDb,
    @Inject(ASSERTION_SIGNER) private readonly signer: AssertionSigner,
    private readonly login: EdgeLoginService,
    private readonly regions: RegionClient,
  ) {}

  private meta(req: EdgeRequest): Meta {
    return { ip: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
  }

  private respond(outcome: LoginOutcome, res: Response) {
    if (outcome.status === 'mfa_required') return outcome;
    res.cookie(EDGE_COOKIE, outcome.token, {
      httpOnly: true,
      secure: this.env.COOKIE_SECURE,
      sameSite: 'lax',
      path: '/',
      expires: outcome.expiresAt,
    });
    return {
      status: outcome.status,
      token: outcome.token,
      expiresAt: outcome.expiresAt,
      regions: outcome.regions,
    };
  }

  @Public()
  @Post('login/password')
  @HttpCode(200)
  async password(
    @Body() body: unknown,
    @Req() req: EdgeRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(z.object({ ...identifierBody, password: z.string().min(1).max(200) }), body);
    return this.respond(
      await this.login.password(
        this.login.parseIdentifier(b.identifier, b.country),
        b.password,
        this.meta(req),
      ),
      res,
    );
  }

  /** Always answers with a challenge id, whether or not the identifier exists. */
  @Public()
  @Post('login/otp/start')
  @HttpCode(200)
  async otpStart(@Body() body: unknown, @Req() req: EdgeRequest) {
    const b = parse(z.object(identifierBody), body);
    return this.login.startOtp(this.login.parseIdentifier(b.identifier, b.country), this.meta(req));
  }

  @Public()
  @Post('login/otp/verify')
  @HttpCode(200)
  async otpVerify(
    @Body() body: unknown,
    @Req() req: EdgeRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(
      z.object({ challengeId: z.string().min(10).max(100), code: z.string().regex(/^\d{6}$/) }),
      body,
    );
    return this.respond(await this.login.verifyOtp(b.challengeId, b.code, this.meta(req)), res);
  }

  @Public()
  @Post('login/mfa')
  @HttpCode(200)
  async mfa(
    @Body() body: unknown,
    @Req() req: EdgeRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(
      z.union([
        z.object({ mfaToken, code: z.string().min(6).max(20) }),
        z.object({ mfaToken, passkey: z.record(z.string(), z.unknown()) }),
      ]),
      body,
    );
    const proof = 'code' in b ? { code: b.code } : { passkey: b.passkey };
    return this.respond(await this.login.verifyMfa(b.mfaToken, proof, this.meta(req)), res);
  }

  @Public()
  @Post('login/mfa/passkey/options')
  @HttpCode(200)
  async mfaPasskeyOptions(@Body() body: unknown, @Req() req: EdgeRequest) {
    const b = parse(z.object({ mfaToken }), body);
    return this.login.passkeyOptions(b.mfaToken, this.meta(req));
  }

  /** Tenant switcher: every organisation the person belongs to, in every region. */
  @Get('tenants')
  async tenants(@Req() req: EdgeRequest) {
    const person = await getPerson(this.db, req.edgeSession!.personId);
    if (!person) throw forbidden();
    const results = await Promise.allSettled(
      person.regions.map(async (region) => {
        const r = await this.regions.call<{ memberships: Array<Record<string, unknown>> }>(
          region,
          'GET',
          `/internal/v1/persons/${person.personId}/memberships`,
        );
        return r.memberships.map((m) => ({ ...m, region, apiUrl: this.regions.publicUrl(region) }));
      }),
    );
    return {
      tenants: results.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])),
      unavailableRegions: person.regions.filter((_, i) => results[i]!.status === 'rejected'),
    };
  }

  /** A one-use, 60-second assertion for one region; the client exchanges it at that region's API. */
  @Post('assertions')
  async assertion(@Body() body: unknown, @Req() req: EdgeRequest) {
    const { region } = parse(z.object({ region: z.enum(['in', 'us']) }), body);
    const s = req.edgeSession!;
    const person = await getPerson(this.db, s.personId);
    if (!person?.regions.includes(region))
      throw new AppError(403, 'no_account_in_region', 'You have no account in that region');
    const assertion = await this.signer.sign(s.personId, region, s.amr as AuthMethod[]);
    return { region, assertion, apiUrl: this.regions.publicUrl(region as Region) };
  }

  @Post('logout')
  @HttpCode(204)
  async logout(@Req() req: EdgeRequest, @Res({ passthrough: true }) res: Response) {
    await revokeEdgeSession(this.db, hashToken(req.edgeToken!));
    res.clearCookie(EDGE_COOKIE, { path: '/' });
  }
}
