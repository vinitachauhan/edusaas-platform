import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { ORG_TYPES } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { Internal } from '../authz/decorators';
import { conflict, notFound } from '../common/errors';
import { parse, uuid } from '../common/validation';
import { ImpersonationService } from '../identity/impersonation.service';
import { ProvisioningService } from '../provisioning/provisioning.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { TenantResolver } from '../tenancy/tenant-resolver.service';

const staffRef = z.object({ staffId: uuid, staffName: z.string().min(1).max(200) });

/**
 * Control plane → region (ADR 0004). Authenticated by the control plane's own
 * service token. The console never touches regional databases directly.
 */
@Internal('control')
@Controller('internal/v1/platform')
export class PlatformInternalController {
  constructor(
    private readonly provisioning: ProvisioningService,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly resolver: TenantResolver,
    private readonly impersonation: ImpersonationService,
  ) {}

  @Post('tenants')
  @HttpCode(201)
  async provision(@Body() body: unknown) {
    const b = parse(
      z.object({
        name: z.string().trim().min(2).max(200),
        subdomain: z.string().regex(/^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])?$/),
        orgType: z.enum(ORG_TYPES),
        country: z.string().regex(/^[A-Z]{2}$/),
        timezone: z.string().min(3).max(64),
        currency: z.string().regex(/^[A-Z]{3}$/),
        owner: z.object({
          identifier: z.string().min(3).max(254),
          displayName: z.string().trim().min(1).max(200),
        }),
        isDemo: z.boolean().default(false),
        by: staffRef,
      }),
      body,
    );
    const t = await this.provisioning.provision({ ...b, provisionedBy: b.by });
    return { tenantId: t.tenantId, branchId: t.branchId };
  }

  @Post('tenants/:tenantId/suspend')
  @HttpCode(200)
  suspend(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    return this.setState(tenantId, 'suspend', body);
  }

  @Post('tenants/:tenantId/reactivate')
  @HttpCode(200)
  reactivate(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    return this.setState(tenantId, 'reactivate', body);
  }

  /** Suspend (keeps the prior state so reactivation restores it) or reactivate. */
  private async setState(tenantId: string, action: 'suspend' | 'reactivate', body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(z.object({ by: staffRef, reason: z.string().trim().min(3).max(1000) }), body);
    const result = await this.db.runAsPlatform(id, async (trx) => {
      const t = await trx
        .selectFrom('app.tenant')
        .select(['subscription_state', 'state_before_suspension', 'subdomain'])
        .executeTakeFirst();
      if (!t || t.subscription_state === 'deleted') throw notFound('Tenant');
      let next: string;
      if (action === 'suspend') {
        if (t.subscription_state === 'suspended')
          throw conflict('already_suspended', 'The organisation is already suspended');
        next = 'suspended';
        await trx
          .updateTable('app.tenant')
          .set({
            subscription_state: next,
            state_before_suspension: t.subscription_state,
            updated_at: new Date(),
          })
          .execute();
      } else {
        if (t.subscription_state !== 'suspended')
          throw conflict('not_suspended', 'The organisation is not suspended');
        next = t.state_before_suspension ?? 'active';
        await trx
          .updateTable('app.tenant')
          .set({ subscription_state: next, state_before_suspension: null, updated_at: new Date() })
          .execute();
      }
      await this.audit.record(
        trx,
        null,
        action === 'suspend' ? 'tenant.suspended' : 'tenant.reactivated',
        { type: 'tenant', id },
        {
          from: t.subscription_state,
          to: next,
          reason: b.reason,
          staffId: b.by.staffId,
          staffName: b.by.staffName,
        },
      );
      return { subdomain: t.subdomain, state: next };
    });
    this.resolver.invalidate(id, result.subdomain);
    return { subscriptionState: result.state };
  }

  /** Counts and configuration only: no personal data (Support Agents see this). */
  @Get('tenants/:tenantId/summary')
  async summary(@Param('tenantId') tenantId: string) {
    const id = parse(uuid, tenantId);
    return this.db.runAsPlatform(id, async (trx) => {
      const t = await trx
        .selectFrom('app.tenant')
        .select([
          'name',
          'subdomain',
          'org_type',
          'country',
          'timezone',
          'currency',
          'subscription_state',
          'enabled_modules',
          'created_at',
        ])
        .executeTakeFirst();
      if (!t) throw notFound('Tenant');
      const counts = (
        await sql<{
          branches: string;
          members: string;
          students: string;
          roles: string;
          groups: string;
        }>`
          select (select count(*) from app.branch) branches,
                 (select count(*) from app.membership where status = 'active') members,
                 (select count(*) from app.student) students,
                 (select count(*) from app.role) roles,
                 (select count(*) from app.academic_group) groups`.execute(trx)
      ).rows[0]!;
      return {
        name: t.name,
        subdomain: t.subdomain,
        orgType: t.org_type,
        country: t.country,
        timezone: t.timezone,
        currency: t.currency,
        subscriptionState: t.subscription_state,
        enabledModules: t.enabled_modules,
        createdAt: t.created_at,
        counts: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, Number(v)])),
      };
    });
  }

  /**
   * Personal data: the member directory. The control plane calls this only for a
   * staff member with an active break-glass grant for this tenant, and logs it.
   */
  @Get('tenants/:tenantId/members')
  async members(@Param('tenantId') tenantId: string) {
    const id = parse(uuid, tenantId);
    return this.db.runAsPlatform(id, async (trx) => {
      const members = await trx
        .selectFrom('app.membership as m')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .select(['m.id', 'm.status', 'u.display_name', 'u.email', 'u.phone'])
        .orderBy('u.display_name')
        .execute();
      const roles = await trx
        .selectFrom('app.role_assignment as ra')
        .innerJoin('app.role as r', 'r.id', 'ra.role_id')
        .select(['ra.membership_id', 'r.name', 'ra.scope_type'])
        .execute();
      return members.map((m) => ({
        membershipId: m.id,
        displayName: m.display_name,
        email: m.email,
        phone: m.phone,
        status: m.status,
        roles: roles
          .filter((r) => r.membership_id === m.id)
          .map((r) => ({ name: r.name, scope: r.scope_type })),
      }));
    });
  }

  @Post('impersonations/:impersonationId/end')
  @HttpCode(200)
  async endImpersonation(@Param('impersonationId') impersonationId: string, @Body() body: unknown) {
    const b = parse(
      z.object({ endedBy: z.string().min(1).max(200), reason: z.string().min(1).max(500) }),
      body,
    );
    return this.impersonation.end(parse(uuid, impersonationId), {
      name: b.endedBy,
      reason: b.reason,
    });
  }
}
