import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { isGstStateCode, isValidGstin, normaliseGstin } from '@edusaas/billing';
import { badRequest, conflict, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { big, CatalogueService, SETTING_KEYS, type BillingSettings } from './catalogue.service';
import { EntitlementsPusher } from './effects.service';
import { BILLING_CLOCK, type BillingClock, GATEWAYS, type GatewayRegistry } from './infra';
import { InvoiceService } from './invoices.service';
import { SubscriptionsService } from './subscriptions.service';

export interface PlanInput {
  key: string;
  name: string;
  description: string;
  modules: string[];
  features: string[];
  limits: Record<string, number | null>;
  minBilledStudents: number;
  graceDays: number;
  readOnlyDays: number;
  isPublic: boolean;
  sort: number;
}

export interface SlabInput {
  cycle: 'monthly' | 'annual';
  slabMin: number;
  slabMax: number | null;
  unitUsdMinor: bigint | null;
}

export interface AddonInput {
  key: string;
  name: string;
  description: string;
  kind: 'recurring' | 'one_time';
  unitLabel: string;
  monthlyUsdMinor: bigint | null;
  annualUsdMinor: bigint | null;
  oneTimeUsdMinor: bigint | null;
  grants: {
    modules?: string[];
    features?: string[];
    limits?: Record<string, number>;
    credits?: Record<string, number>;
  };
  plans: string[] | null;
}

export interface CouponInput {
  code: string;
  name: string;
  kind: 'percent' | 'flat';
  percentOffBp: number | null;
  amountOffUsdMinor: bigint | null;
  duration: 'once' | 'repeating' | 'forever';
  durationCycles: number | null;
  plans: string[] | null;
  tenantId: string | null;
  campaign: string | null;
  expiresAt: Date | null;
  maxRedemptions: number | null;
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Guard against spreadsheet formula injection as well as quoting.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const minorToMajor = (m: bigint, scale = 2) => {
  const neg = m < 0n;
  const a = neg ? -m : m;
  const d = 10n ** BigInt(scale);
  return `${neg ? '-' : ''}${a / d}.${(a % d).toString().padStart(scale, '0')}`;
};

/**
 * Console-side billing operations (ADR 0005 §8): catalogue edits, coupons, credit
 * notes and refunds, the failed-payment queue and the GST report. Every change is
 * written to the platform audit log.
 */
@Injectable()
export class BillingAdminService {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly catalogue: CatalogueService,
    private readonly invoices: InvoiceService,
    private readonly subscriptions: SubscriptionsService,
    private readonly pusher: EntitlementsPusher,
    private readonly audit: PlatformAudit,
    @Inject(GATEWAYS) private readonly gateways: GatewayRegistry,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
  ) {}

  // ------------------------------------------------------------ settings

  async updateSettings(p: Partial<BillingSettings>, me: StaffContext) {
    const now = this.clock.now();
    if (p.defaultPlan) await this.catalogue.plan(p.defaultPlan);
    if (p.retryDays && p.retryDays.some((d, i) => i > 0 && d <= p.retryDays![i - 1]!))
      throw badRequest('invalid_retry_days', 'Retry days must increase');
    for (const [k, v] of Object.entries(p) as [keyof BillingSettings, unknown][]) {
      if (v === undefined) continue;
      await this.db
        .insertInto('platform.billing_setting')
        .values({
          key: SETTING_KEYS[k],
          value: JSON.stringify(v),
          updated_at: now,
          updated_by: me.staffId,
        })
        .onConflict((oc) =>
          oc
            .column('key')
            .doUpdateSet({ value: JSON.stringify(v), updated_at: now, updated_by: me.staffId }),
        )
        .execute();
    }
    await this.audit.record(me, {
      action: 'billing.settings_changed',
      metadata: p as Record<string, unknown>,
    });
    return this.catalogue.settings();
  }

  // --------------------------------------------------------------- plans

  async upsertPlan(p: PlanInput, me: StaffContext) {
    const now = this.clock.now();
    const values = {
      name: p.name,
      description: p.description,
      modules: p.modules,
      features: p.features,
      limits: JSON.stringify(p.limits),
      min_billed_students: p.minBilledStudents,
      grace_days: p.graceDays,
      read_only_days: p.readOnlyDays,
      is_public: p.isPublic,
      sort: p.sort,
      updated_at: now,
    };
    const existed = await this.db
      .selectFrom('platform.plan')
      .select('key')
      .where('key', '=', p.key)
      .executeTakeFirst();
    await this.db
      .insertInto('platform.plan')
      .values({ key: p.key, ...values })
      .onConflict((oc) => oc.column('key').doUpdateSet(values))
      .execute();
    await this.audit.record(me, {
      action: existed ? 'billing.plan_updated' : 'billing.plan_created',
      target: { type: 'plan', id: p.key },
      metadata: { ...p },
    });
    await this.repushPlan(p.key);
    return this.catalogue.plan(p.key);
  }

  async archivePlan(key: string, archived: boolean, me: StaffContext) {
    const settings = await this.catalogue.settings();
    if (archived && settings.defaultPlan === key)
      throw conflict('default_plan', 'Choose another default plan first');
    const r = await this.db
      .updateTable('platform.plan')
      .set({ archived_at: archived ? this.clock.now() : null, updated_at: this.clock.now() })
      .where('key', '=', key)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Plan');
    await this.audit.record(me, {
      action: archived ? 'billing.plan_archived' : 'billing.plan_restored',
      target: { type: 'plan', id: key },
    });
  }

  /**
   * Replaces a plan's slabs for one cycle. Slabs must start at 0, be contiguous and
   * end open; a null price means "contact sales" (custom pricing).
   */
  async setSlabs(
    planKey: string,
    cycle: 'monthly' | 'annual',
    slabs: SlabInput[],
    me: StaffContext,
  ) {
    await this.catalogue.plan(planKey);
    const sorted = [...slabs].sort((a, b) => a.slabMin - b.slabMin);
    if (!sorted.length || sorted[0]!.slabMin !== 0)
      throw badRequest('invalid_slabs', 'The first slab must start at 0');
    for (let i = 0; i < sorted.length; i++) {
      const s = sorted[i]!;
      const next = sorted[i + 1];
      if (s.slabMax !== null && s.slabMax < s.slabMin)
        throw badRequest('invalid_slabs', 'A slab ends before it starts');
      if (next && (s.slabMax === null || next.slabMin !== s.slabMax + 1))
        throw badRequest(
          'invalid_slabs',
          'Slabs must follow on from each other with no gaps or overlaps',
        );
      if (!next && s.slabMax !== null)
        throw badRequest('invalid_slabs', 'The last slab must be open-ended');
      if (s.unitUsdMinor !== null && s.unitUsdMinor < 0n)
        throw badRequest('invalid_slabs', 'Prices cannot be negative');
    }
    const now = this.clock.now();
    const before = await this.catalogue.prices(planKey);
    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('platform.plan_price')
        .select(['id', 'slab_min'])
        .where('plan_key', '=', planKey)
        .where('cycle', '=', cycle)
        .execute();
      const keep = new Map(existing.map((e) => [e.slab_min, e.id]));
      const used = new Set<string>();
      for (const s of sorted) {
        const id = keep.get(s.slabMin);
        if (id) {
          used.add(id);
          await trx
            .updateTable('platform.plan_price')
            .set({ slab_max: s.slabMax, unit_usd_minor: s.unitUsdMinor, updated_at: now })
            .where('id', '=', id)
            .execute();
        } else
          await trx
            .insertInto('platform.plan_price')
            .values({
              plan_key: planKey,
              cycle,
              slab_min: s.slabMin,
              slab_max: s.slabMax,
              unit_usd_minor: s.unitUsdMinor,
              updated_at: now,
            })
            .execute();
      }
      const drop = existing.filter((e) => !used.has(e.id)).map((e) => e.id);
      if (drop.length) {
        await trx
          .deleteFrom('platform.country_price_override')
          .where('plan_price_id', 'in', drop)
          .execute();
        await trx.deleteFrom('platform.plan_price').where('id', 'in', drop).execute();
      }
    });
    await this.audit.record(me, {
      action: 'billing.prices_changed',
      target: { type: 'plan', id: planKey },
      metadata: {
        cycle,
        before: before
          .filter((p) => p.cycle === cycle)
          .map((p) => ({
            min: p.slabMin,
            max: p.slabMax,
            usd: p.unitUsdMinor?.toString() ?? null,
          })),
        after: sorted.map((s) => ({
          min: s.slabMin,
          max: s.slabMax,
          usd: s.unitUsdMinor?.toString() ?? null,
        })),
      },
    });
    return this.catalogue.prices(planKey);
  }

  // -------------------------------------------------------------- add-ons

  async upsertAddon(a: AddonInput, me: StaffContext) {
    const now = this.clock.now();
    for (const p of a.plans ?? []) await this.catalogue.plan(p);
    const values = {
      name: a.name,
      description: a.description,
      kind: a.kind,
      unit_label: a.unitLabel,
      monthly_usd_minor: a.monthlyUsdMinor,
      annual_usd_minor: a.annualUsdMinor,
      one_time_usd_minor: a.oneTimeUsdMinor,
      grants: JSON.stringify(a.grants),
      plans: a.plans,
      updated_at: now,
    };
    await this.db
      .insertInto('platform.addon')
      .values({ key: a.key, ...values })
      .onConflict((oc) => oc.column('key').doUpdateSet(values))
      .execute();
    await this.audit.record(me, {
      action: 'billing.addon_saved',
      target: { type: 'addon', id: a.key },
      metadata: {
        ...a,
        monthlyUsdMinor: a.monthlyUsdMinor?.toString(),
        annualUsdMinor: a.annualUsdMinor?.toString(),
        oneTimeUsdMinor: a.oneTimeUsdMinor?.toString(),
      },
    });
  }

  async archiveAddon(key: string, archived: boolean, me: StaffContext) {
    const r = await this.db
      .updateTable('platform.addon')
      .set({ archived_at: archived ? this.clock.now() : null, updated_at: this.clock.now() })
      .where('key', '=', key)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Add-on');
    await this.audit.record(me, {
      action: archived ? 'billing.addon_archived' : 'billing.addon_restored',
      target: { type: 'addon', id: key },
    });
  }

  /** Adds or removes a recurring add-on on a tenant's subscription (staff-side). */
  async setTenantAddon(tenantId: string, addonKey: string, quantity: number, me: StaffContext) {
    const sub = await this.subscriptions.loadSub(tenantId);
    const addon = (await this.catalogue.addons()).find((a) => a.key === addonKey);
    if (addon?.kind === 'one_time')
      throw badRequest('addon_one_time', 'One-time add-ons are bought, not attached');
    if (!addon || addon.archived) throw notFound('Add-on');
    if (addon.plans?.length && !addon.plans.includes(sub.plan_key))
      throw badRequest('addon_plan', 'This add-on is not available on the plan');
    if (quantity <= 0)
      await this.db
        .deleteFrom('platform.subscription_addon')
        .where('subscription_id', '=', sub.id)
        .where('addon_key', '=', addonKey)
        .execute();
    else
      await this.db
        .insertInto('platform.subscription_addon')
        .values({ subscription_id: sub.id, addon_key: addonKey, quantity })
        .onConflict((oc) => oc.columns(['subscription_id', 'addon_key']).doUpdateSet({ quantity }))
        .execute();
    await this.db
      .updateTable('platform.subscription')
      .set({ version: sql`version + 1`, updated_at: this.clock.now() })
      .where('id', '=', sub.id)
      .execute();
    await this.audit.record(me, {
      action: 'billing.tenant_addon_set',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: { addonKey, quantity },
    });
    await this.pusher.push(tenantId);
  }

  // ------------------------------------------------- countries and prices

  async updateCountry(
    country: string,
    p: Partial<{
      roundingIncrementMinor: bigint;
      roundingMode: 'nearest' | 'up' | 'down';
      fxSource: 'frankfurter' | 'manual';
      active: boolean;
    }>,
    me: StaffContext,
  ) {
    if (p.roundingIncrementMinor !== undefined && p.roundingIncrementMinor < 1n)
      throw badRequest('invalid_increment', 'The rounding step must be at least 1');
    const r = await this.db
      .updateTable('platform.country_profile')
      .set({
        ...(p.roundingIncrementMinor !== undefined
          ? { rounding_increment_minor: p.roundingIncrementMinor }
          : {}),
        ...(p.roundingMode ? { rounding_mode: p.roundingMode } : {}),
        ...(p.fxSource ? { fx_source: p.fxSource } : {}),
        ...(p.active !== undefined ? { active: p.active } : {}),
        updated_at: this.clock.now(),
      })
      .where('country', '=', country)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Country');
    await this.audit.record(me, {
      action: 'billing.country_changed',
      target: { type: 'country', id: country },
      metadata: { ...p, roundingIncrementMinor: p.roundingIncrementMinor?.toString() },
    });
    return (await this.catalogue.countries()).find((c) => c.country === country);
  }

  /** A fixed local price for one slab in one country; null removes it. */
  async setOverride(
    country: string,
    planPriceId: string,
    unitMinor: bigint | null,
    me: StaffContext,
  ) {
    if (!(await this.catalogue.isSupportedCountry(country))) throw notFound('Country');
    const price = await this.db
      .selectFrom('platform.plan_price')
      .select(['id', 'plan_key'])
      .where('id', '=', planPriceId)
      .executeTakeFirst();
    if (!price) throw notFound('Price');
    if (unitMinor === null)
      await this.db
        .deleteFrom('platform.country_price_override')
        .where('country', '=', country)
        .where('plan_price_id', '=', planPriceId)
        .execute();
    else {
      if (unitMinor < 0n) throw badRequest('invalid_amount', 'Prices cannot be negative');
      await this.db
        .insertInto('platform.country_price_override')
        .values({
          country,
          plan_price_id: planPriceId,
          unit_minor: unitMinor,
          updated_at: this.clock.now(),
        })
        .onConflict((oc) =>
          oc
            .columns(['country', 'plan_price_id'])
            .doUpdateSet({ unit_minor: unitMinor, updated_at: this.clock.now() }),
        )
        .execute();
    }
    await this.audit.record(me, {
      action: 'billing.override_changed',
      target: { type: 'plan_price', id: planPriceId },
      metadata: { country, planKey: price.plan_key, unitMinor: unitMinor?.toString() ?? null },
    });
  }

  async updateEntity(
    key: string,
    p: Partial<{
      legalName: string;
      address: string;
      stateCode: string | null;
      gstin: string | null;
      lutArn: string | null;
      taxId: string | null;
      sacCode: string;
    }>,
    me: StaffContext,
  ) {
    const gstin = p.gstin ? normaliseGstin(p.gstin) : p.gstin;
    if (gstin && !isValidGstin(gstin)) throw badRequest('invalid_gstin', 'That GSTIN is not valid');
    if (p.stateCode && !isGstStateCode(p.stateCode))
      throw badRequest('invalid_state', 'Unknown GST state code');
    if (gstin && p.stateCode && gstin.slice(0, 2) !== p.stateCode)
      throw badRequest('state_mismatch', 'The GSTIN belongs to another state');
    const r = await this.db
      .updateTable('platform.billing_entity')
      .set({
        ...(p.legalName !== undefined ? { legal_name: p.legalName } : {}),
        ...(p.address !== undefined ? { address: p.address } : {}),
        ...(p.stateCode !== undefined ? { state_code: p.stateCode } : {}),
        ...(gstin !== undefined ? { gstin } : {}),
        ...(p.lutArn !== undefined ? { lut_arn: p.lutArn } : {}),
        ...(p.taxId !== undefined ? { tax_id: p.taxId } : {}),
        ...(p.sacCode !== undefined ? { sac_code: p.sacCode } : {}),
        updated_at: this.clock.now(),
      })
      .where('key', '=', key)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Billing entity');
    await this.audit.record(me, {
      action: 'billing.entity_changed',
      target: { type: 'billing_entity', id: key },
      metadata: p,
    });
    return this.catalogue.entity(key);
  }

  // -------------------------------------------------------------- coupons

  async listCoupons() {
    const rows = await this.db
      .selectFrom('platform.coupon')
      .selectAll()
      .orderBy('created_at', 'desc')
      .execute();
    return rows.map((c) => ({
      id: c.id,
      code: c.code,
      name: c.name,
      kind: c.kind,
      percentOffBp: c.percent_off_bp,
      amountOffUsdMinor: c.amount_off_usd_minor,
      duration: c.duration,
      durationCycles: c.duration_cycles,
      plans: c.plans,
      tenantId: c.tenant_id,
      campaign: c.campaign,
      expiresAt: c.expires_at,
      maxRedemptions: c.max_redemptions,
      redemptions: c.redemptions,
      active: c.active,
      createdAt: c.created_at,
    }));
  }

  async createCoupon(c: CouponInput, me: StaffContext) {
    if (
      c.kind === 'percent' &&
      (c.percentOffBp === null || c.percentOffBp <= 0 || c.percentOffBp > 10_000)
    )
      throw badRequest('invalid_coupon', 'A percentage must be between 0.01% and 100%');
    if (c.kind === 'flat' && (c.amountOffUsdMinor === null || c.amountOffUsdMinor <= 0n))
      throw badRequest('invalid_coupon', 'A flat discount needs an amount');
    if (c.duration === 'repeating' && !c.durationCycles)
      throw badRequest('invalid_coupon', 'Say how many billing cycles the discount repeats for');
    const code = c.code.trim().toUpperCase();
    const exists = await this.db
      .selectFrom('platform.coupon')
      .select('id')
      .where('code', '=', code)
      .executeTakeFirst();
    if (exists) throw conflict('coupon_exists', 'That code is already in use');
    const row = await this.db
      .insertInto('platform.coupon')
      .values({
        code,
        name: c.name,
        kind: c.kind,
        percent_off_bp: c.kind === 'percent' ? c.percentOffBp : null,
        amount_off_usd_minor: c.kind === 'flat' ? c.amountOffUsdMinor : null,
        duration: c.duration,
        duration_cycles: c.duration === 'repeating' ? c.durationCycles : null,
        plans: c.plans,
        tenant_id: c.tenantId,
        campaign: c.campaign,
        expires_at: c.expiresAt,
        max_redemptions: c.maxRedemptions,
        created_by: me.staffId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(me, {
      action: 'billing.coupon_created',
      target: { type: 'coupon', id: row.id },
      tenantId: c.tenantId ?? undefined,
      metadata: { ...c, code, amountOffUsdMinor: c.amountOffUsdMinor?.toString() ?? null },
    });
    return { id: row.id, code };
  }

  async setCouponActive(id: string, active: boolean, me: StaffContext) {
    const r = await this.db
      .updateTable('platform.coupon')
      .set({ active })
      .where('id', '=', id)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Coupon');
    await this.audit.record(me, {
      action: active ? 'billing.coupon_enabled' : 'billing.coupon_disabled',
      target: { type: 'coupon', id },
    });
  }

  // -------------------------------------------- credit notes and refunds

  /**
   * Issues a credit note; with `refund`, returns the money through the gateway that
   * took it. A refund the gateway refuses leaves the note issued as refund_failed for
   * Finance to settle by hand.
   */
  async creditNote(
    invoiceId: string,
    input: { taxableMinor: bigint | null; reason: string; refund: boolean },
    me: StaffContext,
  ) {
    const now = this.clock.now();
    const cn = await this.db
      .transaction()
      .execute((trx) =>
        this.invoices.createCreditNote(trx, invoiceId, { ...input, staffId: me.staffId, at: now }),
      );
    const inv = await this.db
      .selectFrom('platform.invoice')
      .select(['tenant_id', 'currency', 'number'])
      .where('id', '=', invoiceId)
      .executeTakeFirstOrThrow();
    let refund: {
      status: 'refunded' | 'refund_failed';
      ref: string | null;
      error?: string;
    } | null = null;
    if (input.refund) {
      const pay = await this.db
        .selectFrom('platform.payment')
        .select(['id', 'gateway', 'gateway_ref', 'amount_minor'])
        .where('invoice_id', '=', invoiceId)
        .where('status', '=', 'succeeded')
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      const gateway = pay ? this.gateways.byName(pay.gateway) : null;
      if (!pay?.gateway_ref || !gateway)
        refund = { status: 'refund_failed', ref: null, error: 'No captured payment to refund' };
      else {
        try {
          const ref = await gateway.refund(
            pay.gateway_ref,
            cn.totalMinor,
            inv.currency,
            `refund_${cn.id}`,
          );
          refund = { status: 'refunded', ref };
          if (cn.totalMinor >= big(pay.amount_minor))
            await this.db
              .updateTable('platform.payment')
              .set({ status: 'refunded' })
              .where('id', '=', pay.id)
              .execute();
        } catch (e) {
          refund = { status: 'refund_failed', ref: null, error: (e as Error).message };
        }
      }
      await this.db
        .updateTable('platform.credit_note')
        .set({ status: refund.status, refund_ref: refund.ref })
        .where('id', '=', cn.id)
        .execute();
    }
    await this.audit.record(me, {
      action: 'billing.credit_note_issued',
      target: { type: 'invoice', id: invoiceId },
      tenantId: inv.tenant_id,
      metadata: {
        creditNote: cn.number,
        invoice: inv.number,
        totalMinor: cn.totalMinor.toString(),
        reason: input.reason,
        refund: refund?.status ?? null,
        error: refund?.error,
      },
    });
    return { id: cn.id, number: cn.number, totalMinor: cn.totalMinor.toString(), refund };
  }

  async creditNotes(invoiceId: string) {
    const rows = await this.db
      .selectFrom('platform.credit_note')
      .selectAll()
      .where('invoice_id', '=', invoiceId)
      .orderBy('issued_at')
      .execute();
    return rows.map((c) => ({
      id: c.id,
      number: c.number,
      reason: c.reason,
      taxableMinor: c.taxable_minor,
      taxMinor: c.tax_minor,
      totalMinor: c.total_minor,
      taxLines: c.tax_lines,
      refund: c.refund,
      refundRef: c.refund_ref,
      status: c.status,
      issuedAt: c.issued_at,
    }));
  }

  // ---------------------------------------------- failed-payment queue

  async failedPayments() {
    const rows = await this.db
      .selectFrom('platform.subscription as s')
      .innerJoin('platform.billing_account as a', 'a.tenant_id', 's.tenant_id')
      .leftJoin('platform.tenant_directory as d', 'd.tenant_id', 's.tenant_id')
      .select([
        's.tenant_id',
        's.state',
        's.plan_key',
        's.past_due_since',
        's.next_retry_at',
        's.read_only_since',
        'a.legal_name',
        'a.country',
        'a.currency',
        'd.name',
        'd.region',
      ])
      .where('s.state', 'in', ['past_due', 'read_only', 'suspended'])
      .orderBy('s.past_due_since')
      .execute();
    const out = [];
    for (const r of rows) {
      const inv = await this.db
        .selectFrom('platform.invoice')
        .select([
          'id',
          'number',
          'total_minor',
          'amount_paid_minor',
          'amount_credited_minor',
          'due_at',
          'attempt_count',
        ])
        .where('tenant_id', '=', r.tenant_id)
        .where('status', '=', 'open')
        .orderBy('created_at')
        .executeTakeFirst();
      const last = inv
        ? await this.db
            .selectFrom('platform.payment')
            .select(['failure_reason', 'created_at', 'method_label'])
            .where('invoice_id', '=', inv.id)
            .where('status', '=', 'failed')
            .orderBy('created_at', 'desc')
            .executeTakeFirst()
        : undefined;
      out.push({
        tenantId: r.tenant_id,
        name: r.name ?? r.legal_name,
        region: r.region,
        country: r.country,
        state: r.state,
        planKey: r.plan_key,
        pastDueSince: r.past_due_since,
        readOnlySince: r.read_only_since,
        nextRetryAt: r.next_retry_at,
        invoice: inv
          ? {
              id: inv.id,
              number: inv.number,
              currency: r.currency,
              dueMinor: (
                big(inv.total_minor) -
                big(inv.amount_paid_minor) -
                big(inv.amount_credited_minor)
              ).toString(),
              dueAt: inv.due_at,
              attempts: inv.attempt_count,
            }
          : null,
        lastFailure: last
          ? { reason: last.failure_reason, at: last.created_at, method: last.method_label }
          : null,
      });
    }
    return out;
  }

  /** Staff "retry now": one more off-session charge on the saved method. */
  async retryInvoice(invoiceId: string, me: StaffContext) {
    const inv = await this.db
      .selectFrom('platform.invoice')
      .select(['id', 'tenant_id', 'status', 'attempt_count', 'number'])
      .where('id', '=', invoiceId)
      .executeTakeFirst();
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'open')
      throw conflict('not_payable', 'This invoice is not awaiting payment');
    const result = await this.subscriptions.chargeInvoice(inv.id, inv.attempt_count + 1);
    await this.audit.record(me, {
      action: 'billing.payment_retried',
      target: { type: 'invoice', id: inv.id },
      tenantId: inv.tenant_id,
      metadata: { invoice: inv.number, result },
    });
    return { result };
  }

  // ----------------------------------------------------------- GST report

  /**
   * Outward supplies for GSTR-1 preparation: one row per invoice and credit note
   * issued by the Indian entity in the window, in INR (major units).
   */
  async gstReportCsv(from: Date, to: Date): Promise<string> {
    const entities = await this.db
      .selectFrom('platform.billing_entity')
      .select('key')
      .where('gstin', 'is not', null)
      .execute();
    const keys = entities.map((e) => e.key);
    const header = [
      'document_type',
      'number',
      'date',
      'invoice_ref',
      'customer',
      'customer_gstin',
      'customer_state',
      'place_of_supply',
      'supply_type',
      'sac',
      'currency',
      'taxable_value',
      'cgst',
      'sgst_utgst',
      'igst',
      'total',
      'notes',
    ];
    const lines = [header.join(',')];
    if (!keys.length) return lines.join('\r\n') + '\r\n';
    const invs = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .where('entity_key', 'in', keys)
      .where('number', 'is not', null)
      .where('issued_at', '>=', from)
      .where('issued_at', '<', to)
      .orderBy('issued_at')
      .execute();
    const taxes = invs.length
      ? await this.db
          .selectFrom('platform.invoice_tax')
          .selectAll()
          .where(
            'invoice_id',
            'in',
            invs.map((i) => i.id),
          )
          .execute()
      : [];
    const byInvoice = new Map<string, typeof taxes>();
    for (const t of taxes) byInvoice.set(t.invoice_id, [...(byInvoice.get(t.invoice_id) ?? []), t]);
    const sum = (
      ts: { kind: string; amount_minor?: string; amountMinor?: string }[],
      kinds: string[],
    ) =>
      ts
        .filter((t) => kinds.includes(t.kind))
        .reduce((s, t) => s + big(t.amount_minor ?? t.amountMinor), 0n);
    const supply = (regime: string, cgst: bigint, igst: bigint) =>
      regime === 'export_lut' ? 'EXPWOP' : igst > 0n ? 'INTER' : cgst > 0n ? 'INTRA' : 'NIL';
    for (const i of invs) {
      const ts = byInvoice.get(i.id) ?? [];
      const cgst = sum(ts, ['CGST']);
      const igst = sum(ts, ['IGST']);
      lines.push(
        [
          i.customer.gstin ? 'B2B' : 'B2C',
          i.number,
          i.issued_at?.toISOString().slice(0, 10),
          '',
          i.customer.legalName,
          i.customer.gstin ?? '',
          i.customer.stateCode ?? '',
          i.place_of_supply ?? '',
          supply(i.regime, cgst, igst),
          i.sac ?? '',
          i.currency,
          minorToMajor(big(i.taxable_minor)),
          minorToMajor(cgst),
          minorToMajor(sum(ts, ['SGST', 'UTGST'])),
          minorToMajor(igst),
          minorToMajor(big(i.total_minor)),
          i.status === 'void' ? 'void' : '',
        ]
          .map(csvCell)
          .join(','),
      );
    }
    const cns = await this.db
      .selectFrom('platform.credit_note as c')
      .innerJoin('platform.invoice as i', 'i.id', 'c.invoice_id')
      .select([
        'c.number',
        'c.issued_at',
        'c.taxable_minor',
        'c.total_minor',
        'c.tax_lines',
        'c.reason',
        'i.number as invoice_number',
        'i.customer',
        'i.place_of_supply',
        'i.regime',
        'i.sac',
        'i.currency',
      ])
      .where('i.entity_key', 'in', keys)
      .where('c.issued_at', '>=', from)
      .where('c.issued_at', '<', to)
      .orderBy('c.issued_at')
      .execute();
    for (const c of cns) {
      const cgst = sum(c.tax_lines, ['CGST']);
      const igst = sum(c.tax_lines, ['IGST']);
      lines.push(
        [
          'CDNR',
          c.number,
          c.issued_at.toISOString().slice(0, 10),
          c.invoice_number,
          c.customer.legalName,
          c.customer.gstin ?? '',
          c.customer.stateCode ?? '',
          c.place_of_supply ?? '',
          supply(c.regime, cgst, igst),
          c.sac ?? '',
          c.currency,
          minorToMajor(-big(c.taxable_minor)),
          minorToMajor(-cgst),
          minorToMajor(-sum(c.tax_lines, ['SGST', 'UTGST'])),
          minorToMajor(-igst),
          minorToMajor(-big(c.total_minor)),
          c.reason,
        ]
          .map(csvCell)
          .join(','),
      );
    }
    return lines.join('\r\n') + '\r\n';
  }

  /** Plan changes reach tenants on that plan straight away (modules, limits). */
  private async repushPlan(planKey: string) {
    const subs = await this.db
      .updateTable('platform.subscription')
      .set({ version: sql`version + 1`, updated_at: this.clock.now() })
      .where('plan_key', '=', planKey)
      .where('state', '!=', 'deleted')
      .returning('tenant_id')
      .execute();
    for (const s of subs) await this.pusher.push(s.tenant_id);
  }
}
