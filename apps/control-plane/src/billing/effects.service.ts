import { Inject, Injectable, Logger } from '@nestjs/common';
import { combineEntitlements, type Limits } from '@edusaas/entitlements';
import { RegionClient } from '../infra/region.client';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { CatalogueService } from './catalogue.service';
import { BILLING_SENDER, type BillingSender, type BillingTemplate } from './infra';

export interface PushedEntitlements {
  version: number;
  state: string;
  planKey: string;
  modules: string[];
  features: string[];
  limits: Limits;
  trialEndsAt: string | null;
  upgradeRequired: boolean;
}

/**
 * Sends a subscription's effective entitlements to the tenant's region and mirrors
 * the state into the directory (ADR 0005 §1). A failed push is logged and repaired
 * by the nightly reconcile; regions ignore pushes older than the version they hold.
 */
@Injectable()
export class EntitlementsPusher {
  private readonly logger = new Logger('Entitlements');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly catalogue: CatalogueService,
    private readonly regions: RegionClient,
  ) {}

  async compute(
    tenantId: string,
  ): Promise<{ region: 'in' | 'us'; body: PushedEntitlements } | null> {
    const sub = await this.db
      .selectFrom('platform.subscription as s')
      .innerJoin('platform.billing_account as a', 'a.tenant_id', 's.tenant_id')
      .select([
        's.id',
        's.plan_key',
        's.state',
        's.version',
        's.trial_ends_at',
        's.upgrade_prompted_at',
        'a.region',
      ])
      .where('s.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!sub) return null;
    const plan = await this.catalogue.plan(sub.plan_key);
    const addons = await this.db
      .selectFrom('platform.subscription_addon as sa')
      .innerJoin('platform.addon as a', 'a.key', 'sa.addon_key')
      .select(['a.grants', 'sa.quantity'])
      .where('sa.subscription_id', '=', sub.id)
      .execute();
    const e = combineEntitlements(
      plan,
      addons.map((a) => ({ grant: a.grants, quantity: a.quantity })),
    );
    return {
      region: sub.region,
      body: {
        version: Number(sub.version),
        state: sub.state,
        planKey: plan.key,
        modules: [...e.modules],
        features: [...e.features],
        limits: e.limits,
        trialEndsAt: sub.trial_ends_at?.toISOString() ?? null,
        upgradeRequired: !!sub.upgrade_prompted_at,
      },
    };
  }

  async push(tenantId: string): Promise<boolean> {
    const c = await this.compute(tenantId);
    if (!c) return false;
    await this.db
      .updateTable('platform.tenant_directory')
      .set({
        subscription_state: c.body.state as never,
        plan_key: c.body.planKey,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .execute();
    try {
      await this.regions.call(
        c.region,
        'POST',
        `/internal/v1/platform/tenants/${tenantId}/entitlements`,
        c.body,
      );
      return true;
    } catch (e) {
      this.logger.warn(
        `Entitlements push for ${tenantId} failed; the nightly reconcile will retry: ${(e as Error).message}`,
      );
      return false;
    }
  }
}

/**
 * Billing messages by email, SMS and WhatsApp to the billing contacts. Each
 * (tenant, kind, reference, channel) is sent once, so a retried step never spams.
 */
@Injectable()
export class BillingNotifier {
  private readonly logger = new Logger('BillingNotifier');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_SENDER) private readonly sender: BillingSender,
  ) {}

  async notify(
    tenantId: string,
    template: BillingTemplate,
    ref: string,
    params: Record<string, string> = {},
  ): Promise<void> {
    const a = await this.db
      .selectFrom('platform.billing_account as a')
      .leftJoin('platform.tenant_directory as d', 'd.tenant_id', 'a.tenant_id')
      .select(['a.billing_email', 'a.billing_phone', 'a.legal_name', 'd.name'])
      .where('a.tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!a) return;
    const targets: Array<{ channel: 'email' | 'sms' | 'whatsapp'; to: string }> = [];
    if (a.billing_email) targets.push({ channel: 'email', to: a.billing_email });
    if (a.billing_phone)
      targets.push(
        { channel: 'sms', to: a.billing_phone },
        { channel: 'whatsapp', to: a.billing_phone },
      );
    if (!targets.length) {
      this.logger.warn(`No billing contact for ${tenantId}; ${template} not sent`);
      return;
    }
    for (const t of targets) {
      const r = await this.db
        .insertInto('platform.billing_notification')
        .values({ tenant_id: tenantId, kind: template, ref, channel: t.channel, recipient: t.to })
        .onConflict((oc) => oc.columns(['tenant_id', 'kind', 'ref', 'channel']).doNothing())
        .executeTakeFirst();
      if (Number(r.numInsertedOrUpdatedRows ?? 0) === 0) continue;
      await this.sender
        .send({
          channel: t.channel,
          to: t.to,
          template,
          params: { organisation: a.name ?? a.legal_name, ...params },
        })
        .catch((e: Error) =>
          this.logger.error(`Sending ${template} to ${t.channel} failed: ${e.message}`),
        );
    }
  }
}
