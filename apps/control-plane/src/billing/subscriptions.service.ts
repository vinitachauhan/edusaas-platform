import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import {
  billedStudents,
  type BillingState,
  type Coupon,
  type Cycle,
  isGstStateCode,
  isValidGstin,
  lifecycleAction,
  type LifecycleFacts,
  localUnitPrice,
  nextRetry,
  normaliseGstin,
  periodEnd,
  type PriceLine,
  priceSubscription,
  prorate,
} from '@edusaas/billing';
import { exceedsLimit } from '@edusaas/entitlements';
import type { GlobalDatabase, StoredPriceLine } from '@edusaas/db';
import { badRequest, conflict, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { RegionClient, type Region } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import {
  big,
  bigOrNull,
  CatalogueService,
  type CountryRow,
  type PlanRow,
} from './catalogue.service';
import { CreditGrantsService } from './credits.service';
import { BillingNotifier, EntitlementsPusher } from './effects.service';
import { FxService, type LockedRate } from './fx.service';
import type { MethodHint, PaymentMethodInfo } from './gateways/gateway';
import { BILLING_CLOCK, type BillingClock, GATEWAYS, type GatewayRegistry } from './infra';
import { InvoiceService } from './invoices.service';
import { TaxService } from './tax.service';

type Trx = Transaction<GlobalDatabase>;
type SubRow = Awaited<ReturnType<SubscriptionsService['loadSub']>>;

export interface StartInput {
  tenantId: string;
  region: Region;
  country: string;
  legalName: string;
  planKey?: string | null;
  isDemo?: boolean;
  startedAt?: Date;
  contact?: { email?: string | null; phone?: string | null };
}

export interface Usage {
  activeStudents: number;
  staff: number;
  branches: number;
  takenAt: string | null;
}

export interface Settlement {
  gateway: 'razorpay' | 'stripe' | 'simulated';
  paymentRef: string;
  amountMinor: bigint;
  currency: string;
  method: PaymentMethodInfo | null;
  checkoutId?: string | null;
}

export type Actor = Pick<StaffContext, 'staffId' | 'email' | 'ip'> | null;

const MAX_STEPS = 16;
const ACTIVE_LIKE: BillingState[] = ['active', 'past_due', 'cancelled'];

const storeLines = (lines: PriceLine[]): StoredPriceLine[] =>
  lines.map((l) => ({
    kind: l.kind,
    code: l.code,
    description: l.description,
    quantity: l.quantity,
    unitMinor: l.unitMinor.toString(),
    amountMinor: l.amountMinor.toString(),
    unitUsdMinor: l.unitUsdMinor?.toString() ?? null,
  }));
const loadLines = (lines: StoredPriceLine[]): PriceLine[] =>
  lines.map((l) => ({
    kind: l.kind,
    code: l.code,
    description: l.description,
    quantity: l.quantity,
    unitMinor: BigInt(l.unitMinor),
    amountMinor: BigInt(l.amountMinor),
    unitUsdMinor: l.unitUsdMinor === null ? null : BigInt(l.unitUsdMinor),
  }));

const fmtDay = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The subscription engine (ADR 0005 §4): trials, complimentary access, purchases,
 * upgrades, renewals and dunning. Every state change bumps the version, writes a
 * billing event and pushes entitlements to the tenant's region.
 */
@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger('Subscriptions');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly catalogue: CatalogueService,
    private readonly fx: FxService,
    private readonly invoices: InvoiceService,
    private readonly tax: TaxService,
    private readonly pusher: EntitlementsPusher,
    private readonly notifier: BillingNotifier,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
    @Inject(GATEWAYS) private readonly gateways: GatewayRegistry,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly credits: CreditGrantsService,
  ) {}

  // ------------------------------------------------------------- reading

  async loadSub(tenantId: string, trx?: Trx, lock = false) {
    let q = (trx ?? this.db)
      .selectFrom('platform.subscription')
      .selectAll()
      .where('tenant_id', '=', tenantId);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw notFound('Subscription');
    return s;
  }

  private async account(tenantId: string, trx?: Trx) {
    const a = await (trx ?? this.db)
      .selectFrom('platform.billing_account')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!a) throw notFound('Billing account');
    return a;
  }

  /** Live counts from the region; the latest nightly snapshot if the region is unreachable. */
  async usage(tenantId: string, region: Region): Promise<Usage> {
    try {
      const u = await this.regions.call<{
        activeStudents: number;
        staff: number;
        branches: number;
      }>(region, 'GET', `/internal/v1/platform/tenants/${tenantId}/usage`);
      return { ...u, takenAt: this.clock.now().toISOString() };
    } catch {
      const s = await this.db
        .selectFrom('platform.usage_snapshot')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('taken_on', 'desc')
        .limit(1)
        .executeTakeFirst();
      return {
        activeStudents: s?.active_students ?? 0,
        staff: s?.staff ?? 0,
        branches: s?.branches ?? 0,
        takenAt: s?.taken_at.toISOString() ?? null,
      };
    }
  }

  private async complimentaryLive(tenantId: string, now: Date, trx?: Trx) {
    return (trx ?? this.db)
      .selectFrom('platform.complimentary_grant')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('revoked_at', 'is', null)
      .where('starts_at', '<=', now)
      .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
  }

  private async coupon(
    id: string | null,
  ): Promise<
    | (Coupon & { code: string; name: string; duration: string; durationCycles: number | null })
    | null
  > {
    if (!id) return null;
    const c = await this.db
      .selectFrom('platform.coupon')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!c) return null;
    return {
      kind: c.kind,
      percentOffBp: c.percent_off_bp,
      amountOffUsdMinor: bigOrNull(c.amount_off_usd_minor),
      code: c.code,
      name: c.name,
      duration: c.duration,
      durationCycles: c.duration_cycles,
    };
  }

  /** The coupon if it still applies to the next invoice (once / N cycles / forever). */
  private async couponForNext(sub: { coupon_id: string | null; coupon_cycles_used: number }) {
    const c = await this.coupon(sub.coupon_id);
    if (!c) return null;
    if (c.duration === 'once' && sub.coupon_cycles_used >= 1) return null;
    if (c.duration === 'repeating' && sub.coupon_cycles_used >= (c.durationCycles ?? 0))
      return null;
    return c;
  }

  private async price(
    country: CountryRow,
    plan: PlanRow,
    cycle: Cycle,
    students: number,
    rate: LockedRate,
    coupon: Coupon | null,
  ) {
    const prices = await this.catalogue.prices(plan.key);
    const overrides = await this.catalogue.overrides(country.country);
    return priceSubscription({
      planKey: plan.key,
      planName: plan.name,
      cycle,
      students,
      prices,
      overrides,
      coupon,
      country: {
        currency: country.currency,
        rate: rate.rate,
        roundingIncrementMinor: country.roundingIncrementMinor,
        roundingMode: country.roundingMode,
      },
    });
  }

  // ------------------------------------------------------------- start

  /** Starts a trial (or, for demos, open-ended complimentary access). Idempotent. */
  async ensure(input: StartInput, actor: Actor = null): Promise<{ created: boolean }> {
    const exists = await this.db
      .selectFrom('platform.subscription')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirst();
    if (exists) return { created: false };
    const settings = await this.catalogue.settings();
    const country = await this.catalogue.countryFor(input.country);
    const planKey = input.planKey ?? settings.defaultPlan;
    await this.catalogue.plan(planKey);
    const startedAt = input.startedAt ?? this.clock.now();
    const trialEnds = new Date(startedAt.getTime() + settings.trialDays * 86_400_000);
    const state: BillingState = input.isDemo ? 'complimentary' : 'trialing';
    const created = await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('platform.billing_account')
        .values({
          tenant_id: input.tenantId,
          region: input.region,
          country: input.country,
          currency: country.currency,
          legal_name: input.legalName,
          billing_email: input.contact?.email ?? null,
          billing_phone: input.contact?.phone ?? null,
          gateway: country.gateway,
        })
        .onConflict((oc) => oc.column('tenant_id').doNothing())
        .execute();
      const sub = await trx
        .insertInto('platform.subscription')
        .values({
          tenant_id: input.tenantId,
          plan_key: planKey,
          state,
          trial_ends_at: input.isDemo ? null : trialEnds,
          state_changed_at: startedAt,
        })
        .onConflict((oc) => oc.column('tenant_id').doNothing())
        .returning('id')
        .executeTakeFirst();
      if (!sub) return false;
      if (input.isDemo)
        await trx
          .insertInto('platform.complimentary_grant')
          .values({
            tenant_id: input.tenantId,
            granted_by: actor?.staffId ?? null,
            starts_at: startedAt,
            reason: 'Demo organisation',
          })
          .execute();
      await this.event(
        trx,
        input.tenantId,
        sub.id,
        'subscription.started',
        null,
        state,
        input.isDemo ? 'demo' : 'trial',
        {
          planKey,
          trialEndsAt: input.isDemo ? null : trialEnds.toISOString(),
        },
        actor?.staffId ?? null,
      );
      return true;
    });
    if (created) await this.pusher.push(input.tenantId);
    return { created };
  }

  // ---------------------------------------------------------- overview

  async overview(tenantId: string) {
    const sub = await this.loadSub(tenantId);
    const account = await this.account(tenantId);
    const now = this.clock.now();
    const [plan, country, usage, method, grant, coupon, openInvoice] = await Promise.all([
      this.catalogue.plan(sub.plan_key),
      this.catalogue.countryFor(account.country),
      this.usage(tenantId, account.region),
      sub.payment_method_id
        ? this.db
            .selectFrom('platform.payment_method')
            .select(['id', 'kind', 'label', 'gateway'])
            .where('id', '=', sub.payment_method_id)
            .where('status', '=', 'active')
            .executeTakeFirst()
        : Promise.resolve(undefined),
      this.complimentaryLive(tenantId, now),
      this.coupon(sub.coupon_id),
      this.db
        .selectFrom('platform.invoice')
        .select([
          'id',
          'number',
          'total_minor',
          'amount_paid_minor',
          'amount_credited_minor',
          'due_at',
          'kind',
        ])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'open')
        .orderBy('created_at')
        .executeTakeFirst(),
    ]);
    const rate: LockedRate | null = await this.fx
      .rateFor(country.currency, now, country.fxSource)
      .catch(() => null);
    const plans = await this.catalogue.plans();
    const overrides = await this.catalogue.overrides(country.country);
    const catalogue = await Promise.all(
      plans
        .filter((p) => p.isPublic)
        .map(async (p) => {
          const prices = await this.catalogue.prices(p.key);
          return {
            key: p.key,
            name: p.name,
            description: p.description,
            limits: p.limits,
            features: p.features,
            modules: p.modules,
            minBilledStudents: p.minBilledStudents,
            prices: prices.map((pr) => ({
              cycle: pr.cycle,
              slabMin: pr.slabMin,
              slabMax: pr.slabMax,
              unitMinor:
                pr.unitUsdMinor === null || !rate
                  ? null
                  : localUnitPrice(
                      pr.unitUsdMinor,
                      {
                        currency: country.currency,
                        rate: rate.rate,
                        roundingIncrementMinor: country.roundingIncrementMinor,
                        roundingMode: country.roundingMode,
                      },
                      overrides.get(pr.id),
                    ).toString(),
            })),
          };
        }),
    );
    const due = openInvoice
      ? big(openInvoice.total_minor) -
        big(openInvoice.amount_paid_minor) -
        big(openInvoice.amount_credited_minor)
      : 0n;
    return {
      tenantId,
      state: sub.state,
      planKey: sub.plan_key,
      planName: plan.name,
      cycle: sub.cycle,
      limits: plan.limits,
      trialEndsAt: sub.trial_ends_at,
      currentPeriodStart: sub.current_period_start,
      currentPeriodEnd: sub.current_period_end,
      cancelAtPeriodEnd: sub.cancel_at_period_end || sub.state === 'cancelled',
      pending:
        sub.pending_plan_key || sub.pending_cycle
          ? { planKey: sub.pending_plan_key, cycle: sub.pending_cycle }
          : null,
      complimentary: grant ? { id: grant.id, endsAt: grant.ends_at, reason: grant.reason } : null,
      coupon: coupon ? { code: coupon.code, name: coupon.name } : null,
      currency: account.currency,
      recurringMinor: sub.recurring_minor,
      billedStudents: sub.billed_students,
      upgradeRequired: !!sub.upgrade_prompted_at,
      usage,
      overPlanCap: exceedsLimit(plan.limits, 'students', usage.activeStudents),
      paymentMethod: method ? { kind: method.kind, label: method.label } : null,
      openInvoice: openInvoice
        ? {
            id: openInvoice.id,
            number: openInvoice.number,
            amountDueMinor: due.toString(),
            dueAt: openInvoice.due_at,
            kind: openInvoice.kind,
          }
        : null,
      account: {
        legalName: account.legal_name,
        addressLine1: account.address_line1,
        addressLine2: account.address_line2,
        city: account.city,
        stateCode: account.state_code,
        postalCode: account.postal_code,
        gstin: account.gstin,
        billingEmail: account.billing_email,
        billingPhone: account.billing_phone,
        country: account.country,
      },
      gateway: account.gateway,
      taxRegime: country.taxRegime,
      rate: rate ? { rate: rate.rate, date: rate.date } : null,
      plans: catalogue,
    };
  }

  async updateAccount(
    tenantId: string,
    p: Partial<{
      legalName: string;
      addressLine1: string | null;
      addressLine2: string | null;
      city: string | null;
      stateCode: string | null;
      postalCode: string | null;
      gstin: string | null;
      billingEmail: string | null;
      billingPhone: string | null;
    }>,
  ) {
    const account = await this.account(tenantId);
    let gstin = p.gstin === undefined ? undefined : p.gstin ? normaliseGstin(p.gstin) : null;
    if (gstin && !isValidGstin(gstin))
      throw badRequest('invalid_gstin', 'That GSTIN is not valid. Check the 15 characters.');
    if (gstin && account.country !== 'IN') gstin = null;
    if (account.country === 'IN' && p.stateCode && !isGstStateCode(p.stateCode))
      throw badRequest('invalid_state', 'Choose your state from the list');
    await this.db
      .updateTable('platform.billing_account')
      .set({
        ...(p.legalName !== undefined ? { legal_name: p.legalName } : {}),
        ...(p.addressLine1 !== undefined ? { address_line1: p.addressLine1 } : {}),
        ...(p.addressLine2 !== undefined ? { address_line2: p.addressLine2 } : {}),
        ...(p.city !== undefined ? { city: p.city } : {}),
        ...(p.stateCode !== undefined ? { state_code: p.stateCode } : {}),
        ...(p.postalCode !== undefined ? { postal_code: p.postalCode } : {}),
        ...(gstin !== undefined ? { gstin } : {}),
        ...(p.billingEmail !== undefined ? { billing_email: p.billingEmail } : {}),
        ...(p.billingPhone !== undefined ? { billing_phone: p.billingPhone } : {}),
        updated_at: this.clock.now(),
      })
      .where('tenant_id', '=', tenantId)
      .execute();
  }

  // ------------------------------------------------------ quote and buy

  /**
   * A price locked at today's rate (or, for an upgrade, the period's rate) for the
   * owner to accept. Purchases start a new period; upgrades are prorated (Q4).
   */
  async createQuote(tenantId: string, input: { planKey: string; cycle: Cycle }) {
    const sub = await this.loadSub(tenantId);
    const account = await this.account(tenantId);
    const country = await this.catalogue.countryFor(account.country);
    const plan = await this.catalogue.plan(input.planKey);
    if (plan.archived || !plan.isPublic)
      throw badRequest('plan_unavailable', 'That plan is not available');
    const settings = await this.catalogue.settings();
    const now = this.clock.now();
    const usage = await this.usage(tenantId, account.region);
    if (exceedsLimit(plan.limits, 'students', usage.activeStudents))
      throw badRequest(
        'plan_too_small',
        `${plan.name} allows up to ${plan.limits.students} students; you have ${usage.activeStudents}`,
      );
    const open = await this.db
      .selectFrom('platform.invoice')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'open')
      .executeTakeFirst();
    if (open) throw conflict('invoice_outstanding', 'Pay the outstanding invoice first');

    const inPaidPeriod =
      ACTIVE_LIKE.includes(sub.state) && sub.current_period_end && sub.current_period_end > now;
    if (sub.state === 'cancelled')
      throw conflict('cancelled', 'Resume your subscription before changing plan');
    let lines: PriceLine[];
    let recurring: bigint;
    let rate: LockedRate;
    let students: number;
    let purpose: 'purchase' | 'upgrade';
    if (inPaidPeriod) {
      if (input.cycle !== sub.cycle)
        throw badRequest(
          'cycle_change_at_renewal',
          'Billing cycle changes take effect at your next renewal',
        );
      if (input.planKey === sub.plan_key)
        throw badRequest('nothing_to_change', 'You are already on this plan');
      purpose = 'upgrade';
      rate = {
        id: sub.period_fx_rate_id,
        rate: sub.period_fx_rate ?? '1',
        date: fmtDay(sub.current_period_start!),
        source: 'locked',
      };
      students =
        sub.billed_students ?? billedStudents(usage.activeStudents, plan.minBilledStudents);
      students = Math.max(students, plan.minBilledStudents);
      const priced = await this.price(country, plan, sub.cycle, students, rate, null);
      if (!priced.ok)
        throw badRequest('custom_pricing', 'This plan needs a custom price. Contact sales.');
      const current = big(sub.recurring_minor);
      if (priced.recurringMinor <= current)
        throw badRequest('use_downgrade', 'Moving to a smaller plan takes effect at renewal');
      const amount = prorate(
        current,
        priced.recurringMinor,
        sub.current_period_start!,
        sub.current_period_end!,
        now,
      );
      recurring = priced.recurringMinor;
      lines = [
        {
          kind: 'proration',
          code: plan.key,
          description: `Upgrade to ${plan.name} for ${fmtDay(now)} to ${fmtDay(sub.current_period_end!)}`,
          quantity: 1,
          unitMinor: amount,
          amountMinor: amount,
          unitUsdMinor: null,
        },
      ];
    } else {
      purpose = 'purchase';
      rate = await this.fx.rateFor(country.currency, now, country.fxSource);
      students = billedStudents(usage.activeStudents, plan.minBilledStudents);
      const coupon = await this.couponForNext(sub);
      const priced = await this.price(country, plan, input.cycle, students, rate, coupon);
      if (!priced.ok)
        throw badRequest('custom_pricing', 'This plan needs a custom price. Contact sales.');
      lines = priced.lines;
      recurring = priced.recurringMinor;
    }
    const subtotal = lines.reduce((s, l) => s + l.amountMinor, 0n);
    // Tax shown on the quote; the invoice recomputes it when issued.
    const entity = await this.catalogue.entity(country.entityKey);
    const tax = await this.invoicesTax(country, entity, account, subtotal, `quote:${tenantId}`);
    const taxMinor = tax.reduce((s, t) => s + t.amountMinor, 0n);
    const q = await this.db
      .insertInto('platform.quote')
      .values({
        tenant_id: tenantId,
        purpose,
        plan_key: plan.key,
        cycle: input.cycle,
        students,
        currency: account.currency,
        fx_rate_id: rate.id,
        fx_rate: rate.rate,
        lines: JSON.stringify(storeLines(lines)),
        recurring_minor: recurring.toString(),
        subtotal_minor: subtotal.toString(),
        tax_minor: taxMinor.toString(),
        total_minor: (subtotal + taxMinor).toString(),
        expires_at: new Date(now.getTime() + settings.quoteValidHours * 3_600_000),
      })
      .returning(['id', 'expires_at'])
      .executeTakeFirstOrThrow();
    return {
      id: q.id,
      purpose,
      planKey: plan.key,
      planName: plan.name,
      cycle: input.cycle,
      students,
      currency: account.currency,
      fxRate: rate.rate,
      fxRateDate: rate.date,
      lines: storeLines(lines),
      taxes: tax.map((t) => ({ label: t.label, amountMinor: t.amountMinor.toString() })),
      subtotalMinor: subtotal.toString(),
      taxMinor: taxMinor.toString(),
      totalMinor: (subtotal + taxMinor).toString(),
      expiresAt: q.expires_at,
    };
  }

  /**
   * A quote for a one-time add-on that grants messaging credits (ADR 0011 §5): priced
   * from its USD one-time price at today's rate, taxed like any invoice, and paid
   * through the same accept and checkout flow as plans.
   */
  async createAddonQuote(tenantId: string, input: { addonKey: string; quantity: number }) {
    const sub = await this.loadSub(tenantId);
    if (sub.state === 'cancelled' || sub.state === 'suspended')
      throw conflict('subscription_inactive', 'Reactivate your subscription to buy credits');
    const addon = (await this.catalogue.addons()).find((a) => a.key === input.addonKey);
    if (
      !addon ||
      addon.archived ||
      addon.kind !== 'one_time' ||
      !addon.grants.credits ||
      addon.oneTimeUsdMinor === null
    )
      throw notFound('Credit pack');
    if (addon.plans?.length && !addon.plans.includes(sub.plan_key))
      throw badRequest('addon_plan', 'This pack is not available on your plan');
    const account = await this.account(tenantId);
    const country = await this.catalogue.countryFor(account.country);
    const settings = await this.catalogue.settings();
    const now = this.clock.now();
    const open = await this.db
      .selectFrom('platform.invoice')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'open')
      .executeTakeFirst();
    if (open) throw conflict('invoice_outstanding', 'Pay the outstanding invoice first');
    const rate = await this.fx.rateFor(country.currency, now, country.fxSource);
    const unit = localUnitPrice(addon.oneTimeUsdMinor, {
      currency: country.currency,
      rate: rate.rate,
      roundingIncrementMinor: country.roundingIncrementMinor,
      roundingMode: country.roundingMode,
    });
    const lines: PriceLine[] = [
      {
        kind: 'addon',
        code: addon.key,
        description: addon.name,
        quantity: input.quantity,
        unitMinor: unit,
        amountMinor: unit * BigInt(input.quantity),
        unitUsdMinor: addon.oneTimeUsdMinor,
      },
    ];
    const subtotal = unit * BigInt(input.quantity);
    const entity = await this.catalogue.entity(country.entityKey);
    const tax = await this.invoicesTax(country, entity, account, subtotal, `quote:${tenantId}`);
    const taxMinor = tax.reduce((s, t) => s + t.amountMinor, 0n);
    const q = await this.db
      .insertInto('platform.quote')
      .values({
        tenant_id: tenantId,
        purpose: 'addon',
        addon_key: addon.key,
        addon_quantity: input.quantity,
        plan_key: sub.plan_key,
        cycle: sub.cycle,
        students: sub.billed_students ?? 0,
        currency: account.currency,
        fx_rate_id: rate.id,
        fx_rate: rate.rate,
        lines: JSON.stringify(storeLines(lines)),
        recurring_minor: sub.recurring_minor ?? '0',
        subtotal_minor: subtotal.toString(),
        tax_minor: taxMinor.toString(),
        total_minor: (subtotal + taxMinor).toString(),
        expires_at: new Date(now.getTime() + settings.quoteValidHours * 3_600_000),
      })
      .returning(['id', 'expires_at'])
      .executeTakeFirstOrThrow();
    const credits = Object.fromEntries(
      Object.entries(addon.grants.credits).map(([k, v]) => [k, v * input.quantity]),
    );
    return {
      id: q.id,
      purpose: 'addon' as const,
      addonKey: addon.key,
      addonName: addon.name,
      quantity: input.quantity,
      credits,
      currency: account.currency,
      fxRate: rate.rate,
      fxRateDate: rate.date,
      lines: storeLines(lines),
      taxes: tax.map((t) => ({ label: t.label, amountMinor: t.amountMinor.toString() })),
      subtotalMinor: subtotal.toString(),
      taxMinor: taxMinor.toString(),
      totalMinor: (subtotal + taxMinor).toString(),
      expiresAt: q.expires_at,
    };
  }

  /** Credit packs on sale, priced for the tenant's country today. */
  async creditPacks(tenantId: string) {
    const sub = await this.loadSub(tenantId);
    const account = await this.account(tenantId);
    const country = await this.catalogue.countryFor(account.country);
    const rate = await this.fx.rateFor(country.currency, this.clock.now(), country.fxSource);
    return (await this.catalogue.addons())
      .filter(
        (a) =>
          a.kind === 'one_time' &&
          !a.archived &&
          !!a.grants.credits &&
          a.oneTimeUsdMinor !== null &&
          (!a.plans?.length || a.plans.includes(sub.plan_key)),
      )
      .map((a) => ({
        key: a.key,
        name: a.name,
        description: a.description,
        credits: a.grants.credits,
        currency: account.currency,
        unitMinor: localUnitPrice(a.oneTimeUsdMinor!, {
          currency: country.currency,
          rate: rate.rate,
          roundingIncrementMinor: country.roundingIncrementMinor,
          roundingMode: country.roundingMode,
        }).toString(),
      }));
  }

  private async invoicesTax(
    country: CountryRow,
    entity: Awaited<ReturnType<CatalogueService['entity']>>,
    account: Awaited<ReturnType<SubscriptionsService['account']>>,
    taxable: bigint,
    ref: string,
  ) {
    const t = await this.tax.compute(
      country.taxRegime,
      entity,
      {
        country: account.country,
        gstin: account.gstin,
        stateCode: account.state_code,
        addressLine1: account.address_line1,
        city: account.city,
        postalCode: account.postal_code,
      },
      taxable,
      account.currency,
      ref,
    );
    return t.lines;
  }

  /** Accepts a quote: charges the saved method, or returns a checkout URL. */
  async acceptQuote(
    tenantId: string,
    quoteId: string,
    opts: { returnUrl: string; methodHint?: MethodHint },
  ) {
    const now = this.clock.now();
    const sub = await this.loadSub(tenantId);
    const invoiceId = await this.db.transaction().execute(async (trx) => {
      const q = await trx
        .selectFrom('platform.quote')
        .selectAll()
        .where('id', '=', quoteId)
        .where('tenant_id', '=', tenantId)
        .forUpdate()
        .executeTakeFirst();
      if (!q) throw notFound('Quote');
      if (q.accepted_at) throw conflict('quote_used', 'This quote was already accepted');
      if (q.expires_at <= now)
        throw conflict('quote_expired', 'This quote has expired. Ask for a new one.');
      await trx
        .updateTable('platform.quote')
        .set({ accepted_at: now })
        .where('id', '=', q.id)
        .execute();
      const lines = loadLines(q.lines);
      if (q.purpose === 'upgrade' && lines.every((l) => l.amountMinor === 0n)) {
        // Nothing left to charge this period: switch plan now.
        await trx
          .updateTable('platform.subscription')
          .set({
            plan_key: q.plan_key,
            recurring_minor: q.recurring_minor,
            version: sql`version + 1`,
            updated_at: now,
          })
          .where('id', '=', sub.id)
          .execute();
        await this.event(
          trx,
          tenantId,
          sub.id,
          'plan.upgraded',
          sub.state,
          sub.state,
          'no_charge',
          { to: q.plan_key },
          null,
        );
        return null;
      }
      const rate: LockedRate = {
        id: q.fx_rate_id,
        rate: q.fx_rate,
        date: fmtDay(q.created_at),
        source: q.fx_rate_id ? 'locked' : 'identity',
      };
      if (q.fx_rate_id) {
        const r = await trx
          .selectFrom('platform.fx_rate')
          .select([sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'), 'source'])
          .where('id', '=', q.fx_rate_id)
          .executeTakeFirst();
        if (r) Object.assign(rate, { date: r.day, source: r.source });
      }
      return this.invoices.createDraft(trx, {
        tenantId,
        subscriptionId: sub.id,
        kind: q.purpose,
        lines,
        rate,
        periodStart: q.purpose === 'upgrade' ? now : null,
        periodEnd: q.purpose === 'upgrade' ? sub.current_period_end : null,
        planKey: q.purpose === 'addon' ? null : q.plan_key,
        cycle: q.purpose === 'addon' ? null : q.cycle,
        students: q.purpose === 'addon' ? null : q.students,
        quoteId: q.id,
      });
    });
    if (!invoiceId) {
      await this.pusher.push(tenantId);
      return { status: 'applied' as const };
    }
    if (sub.payment_method_id) {
      const r = await this.chargeInvoice(invoiceId, 1);
      if (r === 'succeeded') return { status: 'paid' as const, invoiceId };
      if (r === 'pending') return { status: 'pending' as const, invoiceId };
    }
    const checkout = await this.startCheckout(invoiceId, opts.returnUrl, opts.methodHint);
    return { status: 'checkout' as const, invoiceId, url: checkout.url };
  }

  /** Checkout for an open invoice (the dunning "pay now" link) or a draft purchase. */
  async payInvoice(
    tenantId: string,
    invoiceId: string,
    opts: { returnUrl: string; methodHint?: MethodHint },
  ) {
    const inv = await this.db
      .selectFrom('platform.invoice')
      .select(['id', 'status'])
      .where('id', '=', invoiceId)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!inv) throw notFound('Invoice');
    if (inv.status !== 'open' && inv.status !== 'draft')
      throw conflict('not_payable', 'This invoice is not awaiting payment');
    const c = await this.startCheckout(invoiceId, opts.returnUrl, opts.methodHint);
    return { status: 'checkout' as const, invoiceId, url: c.url };
  }

  private async startCheckout(invoiceId: string, returnUrl: string, methodHint?: MethodHint) {
    const inv = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .executeTakeFirstOrThrow();
    const account = await this.account(inv.tenant_id);
    const gateway = this.gateways.forAccount(account.gateway);
    const checkoutId = randomUUID();
    const amount =
      big(inv.total_minor) - big(inv.amount_paid_minor) - big(inv.amount_credited_minor);
    if (amount <= 0n) throw conflict('nothing_due', 'Nothing is due on this invoice');
    const r = await gateway.createCheckout({
      checkoutId,
      invoiceId,
      amountMinor: amount,
      currency: inv.currency,
      description: inv.number
        ? `EduSaaS invoice ${inv.number}`
        : `EduSaaS ${inv.plan_key ?? ''} plan`,
      customer: {
        tenantId: inv.tenant_id,
        name: account.legal_name,
        email: account.billing_email,
        phone: account.billing_phone,
        customerRef: account.gateway_customer_ref,
      },
      returnUrl,
      methodHint,
    });
    await this.db
      .insertInto('platform.checkout')
      .values({
        id: checkoutId,
        tenant_id: inv.tenant_id,
        invoice_id: invoiceId,
        gateway: gateway.name,
        gateway_ref: r.gatewayRef,
        url: r.url,
        return_url: returnUrl,
      })
      .execute();
    if (
      r.customerRef &&
      r.customerRef !== account.gateway_customer_ref &&
      gateway.name !== 'simulated'
    )
      await this.db
        .updateTable('platform.billing_account')
        .set({ gateway_customer_ref: r.customerRef })
        .where('tenant_id', '=', inv.tenant_id)
        .execute();
    return { url: r.url, checkoutId };
  }

  /** Off-session charge on the saved method. Succeeded charges are settled here. */
  async chargeInvoice(
    invoiceId: string,
    attempt: number,
  ): Promise<'succeeded' | 'pending' | 'failed' | 'no_method'> {
    const inv = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .executeTakeFirstOrThrow();
    const sub = await this.loadSub(inv.tenant_id);
    const method = sub.payment_method_id
      ? await this.db
          .selectFrom('platform.payment_method')
          .selectAll()
          .where('id', '=', sub.payment_method_id)
          .where('status', '=', 'active')
          .executeTakeFirst()
      : undefined;
    if (!method) return 'no_method';
    const gateway = this.gateways.byName(method.gateway);
    if (!gateway) return 'no_method';
    const account = await this.account(inv.tenant_id);
    const amount =
      big(inv.total_minor) - big(inv.amount_paid_minor) - big(inv.amount_credited_minor);
    const key = `${invoiceId}-${attempt}`;
    const r = await gateway.chargeSaved({
      invoiceId,
      attempt,
      amountMinor: amount,
      currency: inv.currency,
      description: inv.number ? `EduSaaS invoice ${inv.number}` : 'EduSaaS subscription',
      customer: {
        tenantId: inv.tenant_id,
        name: account.legal_name,
        email: account.billing_email,
        phone: account.billing_phone,
        customerRef: account.gateway_customer_ref,
      },
      method: {
        mandateRef: method.mandate_ref,
        customerRef: method.customer_ref,
        simulatedOutcome: method.simulated_outcome,
      },
      idempotencyKey: key,
    });
    await this.db
      .updateTable('platform.invoice')
      .set({ attempt_count: attempt })
      .where('id', '=', invoiceId)
      .execute();
    await this.db
      .insertInto('platform.payment')
      .values({
        invoice_id: invoiceId,
        tenant_id: inv.tenant_id,
        gateway: gateway.name,
        gateway_ref: r.gatewayRef,
        status: r.status === 'succeeded' ? 'pending' : r.status,
        amount_minor: amount.toString(),
        currency: inv.currency,
        method_label: method.label,
        failure_reason: r.status === 'failed' ? r.reason : null,
        attempt,
        idempotency_key: key,
      })
      .onConflict((oc) => oc.column('idempotency_key').doNothing())
      .execute();
    if (r.status === 'succeeded') {
      await this.settle(invoiceId, {
        gateway: gateway.name,
        paymentRef: r.gatewayRef,
        amountMinor: amount,
        currency: inv.currency,
        method: null,
      });
      return 'succeeded';
    }
    return r.status;
  }

  /**
   * Records a successful payment and applies it (idempotent: a second webhook for
   * the same payment changes nothing). Paying at any stage returns the tenant to
   * active (Flow 2).
   */
  async settle(invoiceId: string, s: Settlement): Promise<boolean> {
    const now = this.clock.now();
    const result = await this.db.transaction().execute(async (trx) => {
      const inv = await trx
        .selectFrom('platform.invoice')
        .selectAll()
        .where('id', '=', invoiceId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      // Record the payment even if the invoice was already settled another way.
      await trx
        .insertInto('platform.payment')
        .values({
          invoice_id: invoiceId,
          tenant_id: inv.tenant_id,
          gateway: s.gateway,
          gateway_ref: s.paymentRef,
          status: 'succeeded',
          amount_minor: s.amountMinor.toString(),
          currency: s.currency,
          method_label: s.method?.label ?? null,
          idempotency_key: `${s.gateway}:${s.paymentRef}`,
          settled_at: now,
        })
        .onConflict((oc) =>
          oc
            .columns(['gateway', 'gateway_ref'])
            .doUpdateSet({ status: 'succeeded', settled_at: now }),
        )
        .execute();
      if (inv.status === 'paid' || inv.status === 'void') return null;
      if (inv.status === 'draft') await this.invoices.issue(trx, invoiceId, now);
      await trx
        .updateTable('platform.invoice')
        .set({
          status: 'paid',
          paid_at: now,
          amount_paid_minor: (big(inv.total_minor) - big(inv.amount_credited_minor)).toString(),
        })
        .where('id', '=', invoiceId)
        .execute();
      if (s.checkoutId)
        await trx
          .updateTable('platform.checkout')
          .set({ status: 'completed', completed_at: now })
          .where('id', '=', s.checkoutId)
          .execute();

      const sub = await trx
        .selectFrom('platform.subscription')
        .selectAll()
        .where('tenant_id', '=', inv.tenant_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      let methodId = sub.payment_method_id;
      if (s.method) {
        const m = await trx
          .insertInto('platform.payment_method')
          .values({
            tenant_id: inv.tenant_id,
            gateway: s.gateway,
            kind: s.method.kind,
            label: s.method.label,
            mandate_ref: s.method.mandateRef,
            customer_ref: s.method.customerRef,
            simulated_outcome: s.gateway === 'simulated' ? 'succeed' : null,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (sub.payment_method_id)
          await trx
            .updateTable('platform.payment_method')
            .set({ status: 'revoked' })
            .where('id', '=', sub.payment_method_id)
            .execute();
        methodId = m.id;
      }
      const hasDiscount = big(inv.discount_minor) > 0n;
      const quote = inv.quote_id
        ? await trx
            .selectFrom('platform.quote')
            .select('recurring_minor')
            .where('id', '=', inv.quote_id)
            .executeTakeFirst()
        : undefined;
      const recurring = quote
        ? quote.recurring_minor
        : (
            await trx
              .selectFrom('platform.invoice_line')
              .select(sql<string>`coalesce(sum(amount_minor), 0)`.as('s'))
              .where('invoice_id', '=', invoiceId)
              .where('kind', 'in', ['plan', 'addon'])
              .executeTakeFirstOrThrow()
          ).s;
      const comp = await this.complimentaryLive(inv.tenant_id, now, trx);
      const base = {
        payment_method_id: methodId,
        version: sql<string>`version + 1`,
        updated_at: now,
      };
      let to: BillingState = sub.state;
      if (inv.kind === 'purchase') {
        // First payment converts a trial or complimentary access (draft "Free trial").
        if (comp)
          await trx
            .updateTable('platform.complimentary_grant')
            .set({ revoked_at: now })
            .where('id', '=', comp.id)
            .execute();
        to = 'active';
        await trx
          .updateTable('platform.subscription')
          .set({
            ...base,
            state: to,
            state_changed_at: now,
            plan_key: inv.plan_key!,
            cycle: inv.cycle!,
            current_period_start: now,
            current_period_end: periodEnd(now, inv.cycle!),
            period_fx_rate_id: inv.fx_rate_id,
            period_fx_rate: inv.fx_rate,
            recurring_minor: recurring,
            billed_students: inv.students,
            cancel_at_period_end: false,
            pending_plan_key: null,
            pending_cycle: null,
            past_due_since: null,
            next_retry_at: null,
            read_only_since: null,
            suspended_since: null,
            coupon_cycles_used: hasDiscount ? sub.coupon_cycles_used + 1 : sub.coupon_cycles_used,
          })
          .where('id', '=', sub.id)
          .execute();
      } else if (inv.kind === 'upgrade') {
        await trx
          .updateTable('platform.subscription')
          .set({ ...base, plan_key: inv.plan_key!, recurring_minor: recurring })
          .where('id', '=', sub.id)
          .execute();
      } else if (inv.kind === 'addon') {
        // A credit pack: no change to the plan; the credits go to the region after commit.
        await this.credits.fromInvoice(trx, inv);
        await trx.updateTable('platform.subscription').set(base).where('id', '=', sub.id).execute();
      } else if (inv.kind === 'renewal') {
        // A renewal paid after its period has run out starts a fresh period now, so a
        // suspended tenant is never back-billed for time it could not use.
        const lapsed = inv.period_end && inv.period_end <= now;
        const start = lapsed ? now : inv.period_start!;
        const end = lapsed ? periodEnd(now, inv.cycle ?? sub.cycle) : inv.period_end!;
        to = comp ? 'complimentary' : 'active';
        await trx
          .updateTable('platform.subscription')
          .set({
            ...base,
            state: to,
            state_changed_at: to !== sub.state ? now : sub.state_changed_at,
            current_period_start: start,
            current_period_end: end,
            period_fx_rate_id: inv.fx_rate_id,
            period_fx_rate: inv.fx_rate,
            past_due_since: null,
            next_retry_at: null,
            read_only_since: null,
            suspended_since: null,
            coupon_cycles_used: hasDiscount ? sub.coupon_cycles_used + 1 : sub.coupon_cycles_used,
          })
          .where('id', '=', sub.id)
          .execute();
      }
      await this.event(
        trx,
        inv.tenant_id,
        sub.id,
        'payment.received',
        sub.state,
        to,
        inv.kind,
        {
          invoiceId,
          number: inv.number,
          amountMinor: s.amountMinor.toString(),
          currency: s.currency,
          gateway: s.gateway,
        },
        null,
      );
      if (hasDiscount && sub.coupon_id && sub.coupon_cycles_used === 0)
        await trx
          .updateTable('platform.coupon')
          .set({ redemptions: sql`redemptions + 1` })
          .where('id', '=', sub.coupon_id)
          .execute();
      return {
        tenantId: inv.tenant_id,
        calcRef: inv.tax_calculation_ref,
        number: (
          await trx
            .selectFrom('platform.invoice')
            .select('number')
            .where('id', '=', invoiceId)
            .executeTakeFirstOrThrow()
        ).number,
      };
    });
    if (!result) return false;
    await this.pusher.push(result.tenantId);
    await this.credits.push(result.tenantId);
    await this.notifier.notify(result.tenantId, 'payment_received', invoiceId, {
      invoice: result.number ?? '',
    });
    if (result.calcRef && this.gateways.tax)
      await this.gateways.tax
        .commit(result.calcRef, result.number ?? invoiceId)
        .catch((e: Error) => this.logger.warn(`Stripe Tax commit failed: ${e.message}`));
    return true;
  }

  /** An asynchronous failure (webhook) for a checkout or an off-session charge. */
  async recordFailure(
    invoiceId: string,
    f: {
      gateway: Settlement['gateway'];
      paymentRef: string | null;
      reason: string;
      checkoutId?: string | null;
    },
  ) {
    const now = this.clock.now();
    const inv = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .executeTakeFirst();
    if (!inv) return;
    if (f.paymentRef)
      await this.db
        .insertInto('platform.payment')
        .values({
          invoice_id: invoiceId,
          tenant_id: inv.tenant_id,
          gateway: f.gateway,
          gateway_ref: f.paymentRef,
          status: 'failed',
          amount_minor: inv.total_minor,
          currency: inv.currency,
          failure_reason: f.reason,
          idempotency_key: `${f.gateway}:${f.paymentRef}`,
        })
        .onConflict((oc) =>
          oc
            .columns(['gateway', 'gateway_ref'])
            .doUpdateSet({ status: 'failed', failure_reason: f.reason }),
        )
        .execute();
    if (f.checkoutId)
      await this.db
        .updateTable('platform.checkout')
        .set({ status: 'failed', completed_at: now })
        .where('id', '=', f.checkoutId)
        .execute();
    if (inv.kind === 'renewal' && inv.status === 'open') {
      const settings = await this.catalogue.settings();
      const sub = await this.loadSub(inv.tenant_id);
      const due = inv.due_at ?? now;
      await this.db.transaction().execute(async (trx) => {
        if (sub.state === 'active')
          await this.transition(trx, sub, 'past_due', 'payment_failed', { past_due_since: due });
        await trx
          .updateTable('platform.subscription')
          .set({ next_retry_at: nextRetry(due, now, settings.retryDays) })
          .where('id', '=', sub.id)
          .execute();
      });
      await this.pusher.push(inv.tenant_id);
      await this.notifier.notify(
        inv.tenant_id,
        'payment_failed',
        f.paymentRef ?? `${invoiceId}:${now.toISOString()}`,
        { invoice: inv.number ?? '', reason: f.reason },
      );
    }
  }

  // ------------------------------------------------------------- changes

  /** Downgrades and cycle changes take effect at the next renewal. */
  async scheduleChange(tenantId: string, input: { planKey: string; cycle: Cycle }) {
    const sub = await this.loadSub(tenantId);
    if (!ACTIVE_LIKE.includes(sub.state) || !sub.current_period_end)
      throw conflict('no_paid_period', 'Buy a plan first; changes apply from your next renewal');
    const plan = await this.catalogue.plan(input.planKey);
    if (plan.archived) throw badRequest('plan_unavailable', 'That plan is not available');
    const account = await this.account(tenantId);
    const usage = await this.usage(tenantId, account.region);
    for (const k of ['students', 'staff', 'branches'] as const) {
      const count = k === 'students' ? usage.activeStudents : usage[k];
      if (exceedsLimit(plan.limits, k, count))
        throw badRequest(
          'exceeds_plan_limits',
          `You use ${count} ${k}; ${plan.name} allows ${plan.limits[k]}`,
        );
    }
    const same = input.planKey === sub.plan_key && input.cycle === sub.cycle;
    await this.db
      .updateTable('platform.subscription')
      .set({
        pending_plan_key: same ? null : input.planKey,
        pending_cycle: same ? null : input.cycle,
        updated_at: this.clock.now(),
      })
      .where('id', '=', sub.id)
      .execute();
    await this.db
      .transaction()
      .execute((trx) =>
        this.event(
          trx,
          tenantId,
          sub.id,
          'plan.change_scheduled',
          sub.state,
          sub.state,
          null,
          { planKey: input.planKey, cycle: input.cycle },
          null,
        ),
      );
    return {
      pending: same
        ? null
        : { planKey: input.planKey, cycle: input.cycle, from: sub.current_period_end },
    };
  }

  /** Cancel: full use until the paid period ends, then read-only (Flow 2). */
  async cancel(tenantId: string) {
    const sub = await this.loadSub(tenantId);
    if (sub.state !== 'active')
      throw conflict('not_active', 'Only an active subscription can be cancelled');
    await this.db
      .transaction()
      .execute((trx) =>
        this.transition(trx, sub, 'cancelled', 'owner_cancelled', { cancel_at_period_end: true }),
      );
    await this.pusher.push(tenantId);
  }

  async resume(tenantId: string) {
    const sub = await this.loadSub(tenantId);
    if (sub.state !== 'cancelled')
      throw conflict('not_cancelled', 'The subscription is not cancelled');
    if (!sub.current_period_end || sub.current_period_end <= this.clock.now())
      throw conflict('period_ended', 'The paid period has ended; buy a plan instead');
    await this.db
      .transaction()
      .execute((trx) =>
        this.transition(trx, sub, 'active', 'owner_resumed', { cancel_at_period_end: false }),
      );
    await this.pusher.push(tenantId);
  }

  async removePaymentMethod(tenantId: string) {
    const sub = await this.loadSub(tenantId);
    if (!sub.payment_method_id) return;
    await this.db
      .updateTable('platform.payment_method')
      .set({ status: 'revoked' })
      .where('id', '=', sub.payment_method_id)
      .execute();
    await this.db
      .updateTable('platform.subscription')
      .set({ payment_method_id: null })
      .where('id', '=', sub.id)
      .execute();
  }

  async applyCoupon(tenantId: string, code: string, actor: Actor) {
    const sub = await this.loadSub(tenantId);
    const now = this.clock.now();
    const c = await this.db
      .selectFrom('platform.coupon')
      .selectAll()
      .where('code', '=', code.trim().toUpperCase())
      .executeTakeFirst();
    const invalid = () =>
      badRequest('coupon_invalid', 'That code is not valid for this organisation');
    if (!c || !c.active) throw invalid();
    if (c.expires_at && c.expires_at <= now)
      throw badRequest('coupon_expired', 'That code has expired');
    if (c.max_redemptions !== null && c.redemptions >= c.max_redemptions)
      throw badRequest('coupon_used_up', 'That code has been used up');
    if (c.tenant_id && c.tenant_id !== tenantId) throw invalid();
    if (c.plans?.length && !c.plans.includes(sub.plan_key))
      throw badRequest('coupon_plan', 'That code does not apply to your plan');
    await this.db
      .updateTable('platform.subscription')
      .set({ coupon_id: c.id, coupon_cycles_used: 0, updated_at: now })
      .where('id', '=', sub.id)
      .execute();
    await this.db
      .transaction()
      .execute((trx) =>
        this.event(
          trx,
          tenantId,
          sub.id,
          'coupon.applied',
          sub.state,
          sub.state,
          null,
          { code: c.code },
          actor?.staffId ?? null,
        ),
      );
    if (actor)
      await this.audit.record(actor, {
        action: 'billing.coupon_applied',
        target: { type: 'tenant', id: tenantId },
        tenantId,
        metadata: { code: c.code },
      });
    return { code: c.code, name: c.name };
  }

  async removeCoupon(tenantId: string, actor: Actor) {
    const sub = await this.loadSub(tenantId);
    await this.db
      .updateTable('platform.subscription')
      .set({ coupon_id: null, coupon_cycles_used: 0 })
      .where('id', '=', sub.id)
      .execute();
    if (actor)
      await this.audit.record(actor, {
        action: 'billing.coupon_removed',
        target: { type: 'tenant', id: tenantId },
        tenantId,
      });
  }

  // ------------------------------------------------------- staff actions

  async setTrialEnd(tenantId: string, endsAt: Date, actor: StaffContext) {
    const sub = await this.loadSub(tenantId);
    const now = this.clock.now();
    if (!['trialing', 'read_only', 'suspended'].includes(sub.state) || sub.current_period_end)
      throw conflict(
        'not_in_trial',
        'Only an organisation that has not paid yet can have its trial changed',
      );
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.subscription')
        .set({ trial_ends_at: endsAt, updated_at: now })
        .where('id', '=', sub.id)
        .execute();
      // A trial extended past now reopens the organisation.
      if (sub.state !== 'trialing' && endsAt > now)
        await this.transition(
          trx,
          sub,
          'trialing',
          'trial_extended',
          { read_only_since: null, suspended_since: null },
          actor.staffId,
        );
      else
        await this.event(
          trx,
          tenantId,
          sub.id,
          'trial.changed',
          sub.state,
          sub.state,
          null,
          { trialEndsAt: endsAt.toISOString() },
          actor.staffId,
        );
    });
    await this.audit.record(actor, {
      action: 'billing.trial_changed',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: { from: sub.trial_ends_at, to: endsAt },
    });
    await this.advance(tenantId, now);
    await this.pusher.push(tenantId);
  }

  async grantComplimentary(
    tenantId: string,
    input: { endsAt: Date | null; reason: string },
    actor: StaffContext,
  ) {
    const sub = await this.loadSub(tenantId);
    const now = this.clock.now();
    if (input.endsAt && input.endsAt <= now)
      throw badRequest('invalid_end', 'The end must be in the future');
    const g = await this.db
      .insertInto('platform.complimentary_grant')
      .values({
        tenant_id: tenantId,
        granted_by: actor.staffId,
        starts_at: now,
        ends_at: input.endsAt,
        reason: input.reason,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(actor, {
      action: 'billing.complimentary_granted',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: {
        grantId: g.id,
        endsAt: input.endsAt,
        reason: input.reason,
        stateBefore: sub.state,
      },
    });
    await this.advance(tenantId, now);
    return { id: g.id };
  }

  async revokeComplimentary(tenantId: string, grantId: string, actor: StaffContext) {
    const now = this.clock.now();
    const r = await this.db
      .updateTable('platform.complimentary_grant')
      .set({ revoked_at: now, revoked_by: actor.staffId })
      .where('id', '=', grantId)
      .where('tenant_id', '=', tenantId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) === 0) throw notFound('Complimentary grant');
    await this.audit.record(actor, {
      action: 'billing.complimentary_revoked',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: { grantId },
    });
    await this.advance(tenantId, now);
  }

  // ----------------------------------------------------------- lifecycle

  private async facts(sub: SubRow, now: Date): Promise<LifecycleFacts> {
    const plan = await this.catalogue.plan(sub.plan_key);
    return {
      state: sub.state,
      trialEndsAt: sub.trial_ends_at,
      currentPeriodEnd: sub.current_period_end,
      complimentaryLive: !!(await this.complimentaryLive(sub.tenant_id, now)),
      pastDueSince: sub.past_due_since,
      nextRetryAt: sub.next_retry_at,
      readOnlySince: sub.read_only_since,
      graceDays: plan.graceDays,
      readOnlyDays: plan.readOnlyDays,
    };
  }

  /** Takes every lifecycle step due at `now` for one tenant. Returns the steps taken. */
  async advance(tenantId: string, now = this.clock.now()): Promise<string[]> {
    const steps: string[] = [];
    for (let i = 0; i < MAX_STEPS; i++) {
      const sub = await this.loadSub(tenantId);
      const action = lifecycleAction(await this.facts(sub, now), now);
      if (action.kind === 'none') break;
      steps.push(action.kind);
      switch (action.kind) {
        case 'start_complimentary':
          await this.db
            .transaction()
            .execute((trx) =>
              this.transition(trx, sub, 'complimentary', 'complimentary_granted', {}),
            );
          break;
        case 'end_complimentary':
          await this.db
            .transaction()
            .execute((trx) =>
              this.transition(
                trx,
                sub,
                action.to,
                'complimentary_ended',
                action.to === 'read_only' ? { read_only_since: now } : {},
              ),
            );
          if (action.to === 'read_only')
            await this.notifier.notify(tenantId, 'read_only', `comp:${now.toISOString()}`);
          break;
        case 'end_trial':
          await this.db
            .transaction()
            .execute((trx) =>
              this.transition(trx, sub, 'read_only', 'trial_ended', { read_only_since: now }),
            );
          await this.notifier.notify(
            tenantId,
            'trial_ended',
            sub.trial_ends_at?.toISOString() ?? 'trial',
          );
          break;
        case 'end_cancelled':
          await this.db.transaction().execute((trx) =>
            this.transition(trx, sub, 'read_only', 'cancellation_effective', {
              read_only_since: now,
              cancel_at_period_end: false,
            }),
          );
          await this.notifier.notify(
            tenantId,
            'read_only',
            `cancel:${sub.current_period_end?.toISOString()}`,
          );
          break;
        case 'renew':
          await this.renew(sub, now);
          break;
        case 'retry':
          await this.retry(sub, now);
          break;
        case 'to_read_only':
          await this.db
            .transaction()
            .execute((trx) =>
              this.transition(trx, sub, 'read_only', action.reason, { read_only_since: now }),
            );
          await this.notifier.notify(
            tenantId,
            'read_only',
            `grace:${sub.past_due_since?.toISOString()}`,
          );
          break;
        case 'suspend':
          await this.db
            .transaction()
            .execute((trx) =>
              this.transition(trx, sub, 'suspended', action.reason, { suspended_since: now }),
            );
          await this.notifier.notify(
            tenantId,
            'suspended',
            `ro:${sub.read_only_since?.toISOString()}`,
          );
          break;
      }
    }
    if (steps.length) await this.pusher.push(tenantId);
    return steps;
  }

  private async renew(sub: SubRow, now: Date) {
    const settings = await this.catalogue.settings();
    const account = await this.account(sub.tenant_id);
    const country = await this.catalogue.countryFor(account.country);
    const plan = await this.catalogue.plan(sub.pending_plan_key ?? sub.plan_key);
    const cycle = sub.pending_cycle ?? sub.cycle;
    const usage = await this.usage(sub.tenant_id, account.region);
    const students = billedStudents(usage.activeStudents, plan.minBilledStudents);
    const start = sub.current_period_end!;
    const end = periodEnd(start, cycle);
    const rate = await this.fx.rateFor(country.currency, now, country.fxSource);
    const coupon = await this.couponForNext(sub);
    const priced = await this.price(country, plan, cycle, students, rate, coupon);
    if (!priced.ok) {
      await this.db.transaction().execute((trx) =>
        this.transition(trx, sub, 'past_due', 'custom_pricing', {
          past_due_since: start,
          next_retry_at: null,
        }),
      );
      await this.notifier.notify(sub.tenant_id, 'renewal_needs_quote', start.toISOString());
      return;
    }
    const invoiceId = await this.db.transaction().execute(async (trx) => {
      const id = await this.invoices.createDraft(trx, {
        tenantId: sub.tenant_id,
        subscriptionId: sub.id,
        kind: 'renewal',
        lines: priced.lines,
        rate,
        periodStart: start,
        periodEnd: end,
        planKey: plan.key,
        cycle,
        students,
        dueAt: start,
      });
      await this.invoices.issue(trx, id, now, start);
      await trx
        .updateTable('platform.subscription')
        .set({
          plan_key: plan.key,
          cycle,
          pending_plan_key: null,
          pending_cycle: null,
          recurring_minor: priced.recurringMinor.toString(),
          billed_students: students,
          updated_at: now,
        })
        .where('id', '=', sub.id)
        .execute();
      return id;
    });
    const r = await this.chargeInvoice(invoiceId, 1);
    if (r === 'succeeded') return;
    const fresh = await this.loadSub(sub.tenant_id);
    await this.db.transaction().execute((trx) =>
      this.transition(
        trx,
        fresh,
        'past_due',
        r === 'pending'
          ? 'payment_pending'
          : r === 'no_method'
            ? 'no_payment_method'
            : 'payment_failed',
        {
          past_due_since: start,
          next_retry_at: r === 'failed' ? nextRetry(start, now, settings.retryDays) : null,
        },
      ),
    );
    if (r !== 'pending') {
      const inv = await this.db
        .selectFrom('platform.invoice')
        .select('number')
        .where('id', '=', invoiceId)
        .executeTakeFirstOrThrow();
      await this.notifier.notify(sub.tenant_id, 'payment_failed', `${invoiceId}:1`, {
        invoice: inv.number ?? '',
        attempt: '1',
      });
    }
  }

  private async retry(sub: SubRow, now: Date) {
    const settings = await this.catalogue.settings();
    const inv = await this.db
      .selectFrom('platform.invoice')
      .selectAll()
      .where('tenant_id', '=', sub.tenant_id)
      .where('status', '=', 'open')
      .where('kind', '=', 'renewal')
      .orderBy('created_at')
      .executeTakeFirst();
    if (!inv) {
      await this.db
        .updateTable('platform.subscription')
        .set({ next_retry_at: null })
        .where('id', '=', sub.id)
        .execute();
      return;
    }
    const attempt = inv.attempt_count + 1;
    const r = await this.chargeInvoice(inv.id, attempt);
    if (r === 'succeeded') return;
    const due = inv.due_at ?? now;
    await this.db
      .updateTable('platform.subscription')
      .set({
        next_retry_at: r === 'failed' ? nextRetry(due, now, settings.retryDays) : null,
        updated_at: now,
      })
      .where('id', '=', sub.id)
      .execute();
    if (r !== 'pending')
      await this.notifier.notify(sub.tenant_id, 'payment_failed', `${inv.id}:${attempt}`, {
        invoice: inv.number ?? '',
        attempt: String(attempt),
      });
  }

  private async transition(
    trx: Trx,
    sub: { id: string; tenant_id: string; state: BillingState },
    to: BillingState,
    reason: string,
    extra: Partial<
      Record<
        'past_due_since' | 'next_retry_at' | 'read_only_since' | 'suspended_since',
        Date | null
      >
    > & { cancel_at_period_end?: boolean },
    actorStaffId: string | null = null,
  ) {
    const now = this.clock.now();
    await trx
      .updateTable('platform.subscription')
      .set({
        ...extra,
        state: to,
        state_changed_at: now,
        version: sql`version + 1`,
        updated_at: now,
      })
      .where('id', '=', sub.id)
      .execute();
    await this.event(
      trx,
      sub.tenant_id,
      sub.id,
      'state.changed',
      sub.state,
      to,
      reason,
      {},
      actorStaffId,
    );
  }

  private async event(
    trx: Trx,
    tenantId: string,
    subscriptionId: string | null,
    kind: string,
    from: string | null,
    to: string | null,
    reason: string | null,
    metadata: Record<string, unknown>,
    actorStaffId: string | null,
  ) {
    await trx
      .insertInto('platform.billing_event')
      .values({
        tenant_id: tenantId,
        subscription_id: subscriptionId,
        kind,
        from_state: from,
        to_state: to,
        reason,
        metadata: JSON.stringify(metadata),
        actor_staff_id: actorStaffId,
        at: this.clock.now(),
      })
      .execute();
  }
}
