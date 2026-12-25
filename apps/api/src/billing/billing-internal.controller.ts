import { Body, Controller, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { LIMIT_KEYS, SUBSCRIPTION_STATES } from '@edusaas/entitlements';
import { AuditService } from '../audit/audit.service';
import { Internal } from '../authz/decorators';
import { notFound } from '../common/errors';
import { parse, uuid } from '../common/validation';
import { TenantDb } from '../tenancy/tenant-db.service';
import { TenantResolver } from '../tenancy/tenant-resolver.service';
import { countUsage } from './plan-limits';

const entitlementsBody = z.object({
  version: z.number().int().min(0),
  state: z.enum(SUBSCRIPTION_STATES),
  planKey: z.string().min(1).max(40),
  modules: z.array(z.string().max(50)).max(100),
  features: z.array(z.string().max(50)).max(100),
  limits: z.record(z.enum(LIMIT_KEYS), z.number().int().min(0).nullable()),
  trialEndsAt: z.string().datetime().nullable(),
  upgradeRequired: z.boolean(),
});

/** Control plane → region: entitlements and usage (ADR 0005 §1, §7). */
@Internal('control')
@Controller('internal/v1/platform/tenants/:tenantId')
export class BillingInternalController {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly resolver: TenantResolver,
  ) {}

  /**
   * Applies pushed entitlements. A push older than the one held is ignored, so
   * retries and the nightly reconcile cannot roll a tenant back. While platform
   * staff have the tenant suspended, the billing state is kept aside and applied on
   * reactivation.
   */
  @Post('entitlements')
  @HttpCode(200)
  async entitlements(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(entitlementsBody, body);
    const r = await this.db.runAsPlatform(id, async (trx) => {
      const t = await trx
        .selectFrom('app.tenant')
        .select([
          'subdomain',
          'subscription_state',
          'state_before_suspension',
          'entitlements_version',
          'plan_key',
          'enabled_modules',
        ])
        .forUpdate()
        .executeTakeFirst();
      if (!t) throw notFound('Tenant');
      if (t.subscription_state === 'deleted')
        return { subdomain: t.subdomain, applied: false, state: t.subscription_state };
      if (Number(t.entitlements_version) > b.version)
        return { subdomain: t.subdomain, applied: false, state: t.subscription_state };
      const staffSuspended = t.state_before_suspension !== null;
      const state = staffSuspended ? t.subscription_state : b.state;
      await trx
        .updateTable('app.tenant')
        .set({
          ...(staffSuspended
            ? { state_before_suspension: b.state }
            : { subscription_state: b.state }),
          plan_key: b.planKey,
          enabled_modules: b.modules,
          features: b.features,
          limits: JSON.stringify(b.limits) as never,
          trial_ends_at: b.trialEndsAt ? new Date(b.trialEndsAt) : null,
          upgrade_required: b.upgradeRequired,
          entitlements_version: b.version,
          updated_at: new Date(),
        })
        .execute();
      if (t.subscription_state !== state || t.plan_key !== b.planKey)
        await this.audit.record(
          trx,
          null,
          'tenant.entitlements_changed',
          { type: 'tenant', id },
          {
            fromState: t.subscription_state,
            toState: state,
            fromPlan: t.plan_key,
            toPlan: b.planKey,
            version: b.version,
            heldWhileSuspended: staffSuspended,
          },
        );
      return { subdomain: t.subdomain, applied: true, state };
    });
    this.resolver.invalidate(id, r.subdomain);
    return { applied: r.applied, subscriptionState: r.state };
  }

  /** Counts for metering and limit checks: no personal data. */
  @Get('usage')
  async usage(@Param('tenantId') tenantId: string) {
    const id = parse(uuid, tenantId);
    const u = await this.db.runAsPlatform(id, (trx) => countUsage(trx));
    return { ...u, takenAt: new Date().toISOString() };
  }
}
