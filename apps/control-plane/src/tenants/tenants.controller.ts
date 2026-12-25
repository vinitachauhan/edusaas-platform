import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { forbidden, notFound, parse, uuid } from '@edusaas/http';
import { ORG_TYPES } from '@edusaas/permissions';
import { PlatformAudit } from '../audit/platform-audit.service';
import { SubscriptionsService } from '../billing/subscriptions.service';
import { RequirePlatform, Staff } from '../infra/decorators';
import { RegionClient } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

const PAGE = 50;

/**
 * Tenants (ADR 0004). Listing and search read the global directory, which holds
 * no personal data; anything inside a tenant comes from its region.
 */
@Controller('v1/tenants')
export class TenantsController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  @RequirePlatform('platform.tenants.view')
  @Get()
  async list(@Query() query: unknown) {
    const q = parse(
      z.object({
        q: z.string().trim().max(100).optional(),
        status: z.enum(['provisioning', 'active', 'suspended', 'deleted']).optional(),
        region: z.enum(['in', 'us']).optional(),
        orgType: z.enum(ORG_TYPES).optional(),
        demo: z.enum(['true', 'false']).optional(),
        page: z.coerce.number().int().min(1).max(10_000).default(1),
      }),
      query,
    );
    const like = q.q ? `${q.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    const rows = await this.db
      .selectFrom('platform.tenant_directory')
      .select([
        'tenant_id',
        'name',
        'subdomain',
        'region',
        'org_type',
        'status',
        'country',
        'plan_key',
        'subscription_state',
        'is_demo',
        'created_at',
      ])
      .$if(!!like, (b) =>
        b.where((eb) =>
          eb.or([eb(eb.fn('lower', ['name']), 'like', like!), eb('subdomain', 'like', like!)]),
        ),
      )
      .$if(!!q.status, (b) => b.where('status', '=', q.status!))
      .$if(!!q.region, (b) => b.where('region', '=', q.region!))
      .$if(!!q.orgType, (b) => b.where('org_type', '=', q.orgType!))
      .$if(!!q.demo, (b) => b.where('is_demo', '=', q.demo === 'true'))
      .orderBy('created_at', 'desc')
      .limit(PAGE + 1)
      .offset((q.page - 1) * PAGE)
      .execute();
    return {
      tenants: rows.slice(0, PAGE).map((t) => ({
        id: t.tenant_id,
        name: t.name,
        subdomain: t.subdomain,
        region: t.region,
        orgType: t.org_type,
        status: t.status,
        country: t.country,
        planKey: t.plan_key,
        subscriptionState: t.subscription_state,
        isDemo: t.is_demo,
        createdAt: t.created_at,
      })),
      page: q.page,
      hasMore: rows.length > PAGE,
    };
  }

  /** Directory entry plus the region's configuration and counts (no personal data). */
  @RequirePlatform('platform.tenants.view')
  @Get(':id')
  async get(@Param('id') id: string) {
    const t = await this.entry(id);
    const summary = await this.regions.call<Record<string, unknown>>(
      t.region,
      'GET',
      `/internal/v1/platform/tenants/${t.tenant_id}/summary`,
    );
    return {
      id: t.tenant_id,
      region: t.region,
      status: t.status,
      isDemo: t.is_demo,
      planKey: t.plan_key,
      ...summary,
    };
  }

  @RequirePlatform('platform.tenants.create', 'platform.tenants.create_demo')
  @Post()
  async create(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        region: z.enum(['in', 'us']),
        name: z.string().trim().min(2).max(200),
        subdomain: z
          .string()
          .toLowerCase()
          .regex(/^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])?$/),
        orgType: z.enum(ORG_TYPES),
        country: z.string().regex(/^[A-Z]{2}$/),
        timezone: z.string().min(3).max(64),
        currency: z.string().regex(/^[A-Z]{3}$/),
        owner: z.object({
          identifier: z.string().min(3).max(254),
          displayName: z.string().trim().min(1).max(200),
        }),
        isDemo: z.boolean().default(false),
      }),
      body,
    );
    // Sales may create demo tenants only.
    if (!b.isDemo && !me.permissions.has('platform.tenants.create'))
      throw forbidden('You can create demo organisations only');
    if (
      b.isDemo &&
      !me.permissions.has('platform.tenants.create_demo') &&
      !me.permissions.has('platform.tenants.create')
    )
      throw forbidden();
    const { region, ...rest } = b;
    const r = await this.regions.call<{ tenantId: string }>(
      region,
      'POST',
      '/internal/v1/platform/tenants',
      {
        ...rest,
        by: { staffId: me.staffId, staffName: me.displayName },
      },
    );
    // Trial (or open-ended complimentary access for demos) starts with the tenant (Flow 1).
    await this.subscriptions.ensure(
      { tenantId: r.tenantId, region, country: b.country, legalName: b.name, isDemo: b.isDemo },
      me,
    );
    await this.audit.record(me, {
      action: b.isDemo ? 'tenant.created_demo' : 'tenant.created',
      target: { type: 'tenant', id: r.tenantId },
      tenantId: r.tenantId,
      metadata: {
        name: b.name,
        subdomain: b.subdomain,
        region,
        orgType: b.orgType,
        country: b.country,
      },
    });
    return { id: r.tenantId };
  }

  @RequirePlatform('platform.tenants.suspend')
  @Post(':id/suspend')
  @HttpCode(200)
  suspend(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.setState(me, id, 'suspend', body);
  }

  @RequirePlatform('platform.tenants.suspend')
  @Post(':id/reactivate')
  @HttpCode(200)
  reactivate(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.setState(me, id, 'reactivate', body);
  }

  private async setState(
    me: StaffContext,
    id: string,
    action: 'suspend' | 'reactivate',
    body: unknown,
  ) {
    const { reason } = parse(z.object({ reason: z.string().trim().min(3).max(1000) }), body);
    const t = await this.entry(id);
    const r = await this.regions.call<{ subscriptionState: string }>(
      t.region,
      'POST',
      `/internal/v1/platform/tenants/${t.tenant_id}/${action}`,
      {
        reason,
        by: { staffId: me.staffId, staffName: me.displayName },
      },
    );
    const status = action === 'suspend' ? 'suspended' : 'active';
    await this.db
      .updateTable('platform.tenant_directory')
      .set({ status, updated_at: new Date() })
      .where('tenant_id', '=', t.tenant_id)
      .execute();
    await this.audit.record(me, {
      action: action === 'suspend' ? 'tenant.suspended' : 'tenant.reactivated',
      target: { type: 'tenant', id: t.tenant_id },
      tenantId: t.tenant_id,
      metadata: { reason },
    });
    return { status, subscriptionState: r.subscriptionState };
  }

  private async entry(id: string) {
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'region', 'status', 'is_demo', 'plan_key'])
      .where('tenant_id', '=', parse(uuid, id))
      .executeTakeFirst();
    if (!t) throw notFound('Organisation');
    return t;
  }
}
