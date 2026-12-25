import { Body, Controller, Delete, HttpCode, Inject, Param, Patch, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import {
  IdentifierConflictError,
  releaseTenant,
  reserveTenant,
  resolveOrCreatePerson,
  setTenantStatus,
  SubdomainTakenError,
} from '@edusaas/directory';
import { conflict, parse, uuid } from '@edusaas/http';
import { Internal } from '../infra/decorators';
import { GLOBAL_DB, type GlobalDb } from '../infra/tokens';

const region = z.enum(['in', 'us']);

/** Regional APIs → control plane. */
@Internal()
@Controller('internal/v1')
export class EdgeInternalController {
  constructor(@Inject(GLOBAL_DB) private readonly db: GlobalDb) {}

  @Post('persons/resolve')
  @HttpCode(200)
  async resolvePerson(@Body() body: unknown) {
    const b = parse(
      z.object({
        identifiers: z
          .array(
            z.object({
              kind: z.enum(['email', 'phone']),
              hmac: z.string().regex(/^[0-9a-f]{64}$/),
            }),
          )
          .min(1)
          .max(5),
        region,
      }),
      body,
    );
    try {
      return await resolveOrCreatePerson(this.db, b.identifiers, b.region);
    } catch (e) {
      if (e instanceof IdentifierConflictError) throw conflict('identifier_conflict', e.message);
      throw e;
    }
  }

  @Post('tenants')
  @HttpCode(201)
  async reserve(@Body() body: unknown) {
    const b = parse(
      z.object({
        tenantId: uuid,
        region,
        subdomain: z.string().min(3).max(63),
        orgType: z.string().min(1),
        name: z.string().trim().min(1).max(200),
        country: z.string().regex(/^[A-Z]{2}$/),
        isDemo: z.boolean().default(false),
      }),
      body,
    );
    try {
      await reserveTenant(this.db, b);
    } catch (e) {
      if (e instanceof SubdomainTakenError) throw conflict('subdomain_taken', e.message);
      throw e;
    }
    return { reserved: true };
  }

  @Patch('tenants/:tenantId')
  @HttpCode(204)
  async status(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const b = parse(z.object({ status: z.enum(['active', 'suspended', 'deleted']) }), body);
    await setTenantStatus(this.db, parse(uuid, tenantId), b.status);
  }

  @Delete('tenants/:tenantId')
  @HttpCode(204)
  async release(@Param('tenantId') tenantId: string) {
    await releaseTenant(this.db, parse(uuid, tenantId));
  }
}
