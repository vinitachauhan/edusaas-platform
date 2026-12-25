import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { ORG_TYPES } from '@edusaas/permissions';
import { Internal } from '../authz/decorators';
import { parse, uuid } from '../common/validation';
import { SignupService } from './signup.service';

const country = z.string().regex(/^[A-Z]{2}$/);

/** Auth edge → region: self-serve signup (Flow 1). */
@Internal('edge')
@Controller('internal/v1/signup')
export class SignupController {
  constructor(private readonly signup: SignupService) {}

  @Post('start')
  @HttpCode(200)
  start(@Body() body: unknown) {
    const b = parse(
      z.object({
        identifier: z.object({
          kind: z.enum(['email', 'phone']),
          value: z.string().min(3).max(254),
        }),
        country,
        ip: z.string().max(64).nullish(),
      }),
      body,
    );
    return this.signup.start(b.identifier, b.country, b.ip);
  }

  @Post('complete')
  @HttpCode(200)
  complete(@Body() body: unknown) {
    const b = parse(
      z.object({
        signupId: uuid,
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
        ip: z.string().max(64).nullish(),
      }),
      body,
    );
    return this.signup.complete(b);
  }
}
