import { Body, Controller, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { getPerson } from '@edusaas/directory';
import { AppError, parse, type RateLimiter, tooManyRequests } from '@edusaas/http';
import { ORG_TYPES } from '@edusaas/permissions';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { Public } from '../infra/decorators';
import { EDGE_COOKIE, type EdgeRequest } from '../infra/edge.guard';
import { type Region, RegionClient } from '../infra/region.client';
import { GLOBAL_DB, type GlobalDb, RATE_LIMITER } from '../infra/tokens';
import { EdgeLoginService } from '../login/login.service';

/** Where an organisation's data lives, by its country (D2: India in India, the rest in the US). */
const SIGNUP_COUNTRIES: Record<string, Region> = { IN: 'in', US: 'us' };
const country = z
  .string()
  .toUpperCase()
  .refine((c) => c in SIGNUP_COUNTRIES, 'Signup is open for India and the United States');

/**
 * Self-serve signup (Flow 1). The edge picks the region from the country, the
 * region proves the email or phone and provisions the organisation, and the edge
 * signs the new owner in (through MFA if their existing account has it).
 */
@Public()
@Controller('v1/signup')
export class SignupController {
  constructor(
    @Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv,
    @Inject(GLOBAL_DB) private readonly db: GlobalDb,
    @Inject(RATE_LIMITER) private readonly limiter: RateLimiter,
    private readonly login: EdgeLoginService,
    private readonly regions: RegionClient,
  ) {}

  private async limit(key: string, max: number, windowSeconds: number) {
    const r = await this.limiter.hit(key, max, windowSeconds);
    if (!r.allowed) throw tooManyRequests(r.retryAfterSeconds);
  }

  @Post('start')
  @HttpCode(200)
  async start(@Body() body: unknown, @Req() req: EdgeRequest) {
    const b = parse(z.object({ identifier: z.string().min(3).max(254), country }), body);
    if (req.ip) await this.limit(`edge:signup:ip:${req.ip}`, 20, 15 * 60);
    const region = SIGNUP_COUNTRIES[b.country]!;
    const identifier = this.login.parseIdentifier(b.identifier, b.country);
    const r = await this.regions.call<{ signupId: string }>(
      region,
      'POST',
      '/internal/v1/signup/start',
      {
        identifier,
        country: b.country,
        ip: req.ip ?? null,
      },
    );
    return { signupId: `${region}.${r.signupId}` };
  }

  @Post('complete')
  @HttpCode(200)
  async complete(
    @Body() body: unknown,
    @Req() req: EdgeRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const b = parse(
      z.object({
        signupId: z.string().min(10).max(100),
        code: z.string().regex(/^\d{6}$/),
        country,
        organisation: z.object({
          name: z.string().trim().min(2).max(200),
          subdomain: z
            .string()
            .toLowerCase()
            .regex(/^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])?$/),
          orgType: z.enum(ORG_TYPES),
          timezone: z.string().min(3).max(64),
        }),
        owner: z.object({ displayName: z.string().trim().min(1).max(200) }),
      }),
      body,
    );
    const dot = b.signupId.indexOf('.');
    const region = b.signupId.slice(0, dot);
    if (dot < 1 || !this.regions.isKnown(region) || SIGNUP_COUNTRIES[b.country] !== region)
      throw new AppError(400, 'invalid_code', 'That code is not correct or has expired');
    const meta = { ip: req.ip ?? null, userAgent: req.header('user-agent') ?? null };
    const created = await this.regions.call<{
      tenantId: string;
      personId: string;
      subdomain: string;
    }>(region, 'POST', '/internal/v1/signup/complete', {
      signupId: b.signupId.slice(dot + 1),
      code: b.code,
      country: b.country,
      organisation: b.organisation,
      owner: b.owner,
      ip: meta.ip,
    });
    const person = await getPerson(this.db, created.personId);
    if (!person)
      throw new AppError(
        500,
        'signup_incomplete',
        'Your organisation was created; sign in to continue',
      );
    // The code proved the email/phone (amr otp); an existing account with MFA still needs it.
    const outcome = await this.login.afterFirstFactor(person, ['otp'], meta);
    const tenant = {
      id: created.tenantId,
      subdomain: created.subdomain,
      region,
      apiUrl: this.regions.publicUrl(region),
    };
    if (outcome.status === 'mfa_required') return { ...outcome, tenant };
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
      tenant,
    };
  }
}
