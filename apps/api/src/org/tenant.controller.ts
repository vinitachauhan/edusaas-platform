import { Controller, Get } from '@nestjs/common';
import { FeatureFlags } from '../flags/feature-flags.service';
import { PERMISSIONS } from '@edusaas/permissions';
import { termsFor } from '../common/tenant-data';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';

@Controller('v1')
export class TenantController {
  constructor(private readonly flags: FeatureFlags) {}

  /** The current organisation and what the caller can do in it (drives the UI). */
  @Get('tenant')
  async current(@Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const imp = requireSession(ctx).impersonation;
    const m = requireMember(ctx);
    const permissions: Record<string, string[]> = {};
    for (const g of m.grants) (permissions[g.permission] ??= []).push(g.scope.type);
    return {
      tenant: {
        id: t.tenantId,
        name: t.name,
        subdomain: t.subdomain,
        orgType: t.orgType,
        subscriptionState: t.subscriptionState,
        timezone: t.timezone,
        country: t.country,
        currency: t.currency,
        planKey: t.planKey,
        planFeatures: t.features ?? [],
        /** Plan modules, or null for all (Phase 7 pages hide what the plan lacks). */
        enabledModules: t.enabledModules,
        limits: t.limits,
        trialEndsAt: t.trialEndsAt,
        upgradeRequired: t.upgradeRequired,
        /** What this organisation calls its groups and people (ADR 0007 §1). */
        terminology: termsFor(t),
      },
      membershipId: m.membershipId,
      permissions: Object.fromEntries(
        Object.entries(permissions).map(([k, v]) => [k, [...new Set(v)]]),
      ),
      features: await this.flags.all(t.tenantId),
      /** Drives the banner shown on every page while platform staff act as this person. */
      impersonation: imp
        ? { staffName: imp.staffName, ticketRef: imp.ticketRef, endsAt: imp.endsAt }
        : null,
    };
  }

  @Get('permissions')
  catalogue() {
    return PERMISSIONS.map((p) => ({
      key: p.key,
      module: p.module,
      action: p.action,
      scopes: p.scopes,
      description: p.description,
      delegable: !!p.delegable,
      sensitive: !!p.sensitive,
    }));
  }
}
