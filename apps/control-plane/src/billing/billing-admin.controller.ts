import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { LIMIT_KEYS, PLAN_FEATURES } from '@edusaas/entitlements';
import { notFound, parse, uuid } from '@edusaas/http';
import { MODULES } from '@edusaas/permissions';
import { PlatformAudit } from '../audit/platform-audit.service';
import { RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { AnalyticsService } from './analytics.service';
import { CreditGrantsService } from './credits.service';
import { BillingAdminService } from './billing-admin.service';
import { CatalogueService } from './catalogue.service';
import { BillingClockService } from './clock.service';
import { FxService } from './fx.service';
import { BILLING_CLOCK, type BillingClock } from './infra';
import { InvoiceService } from './invoices.service';
import { SubscriptionsService } from './subscriptions.service';

const minor = z
  .union([z.string().regex(/^\d{1,15}$/), z.number().int().min(0).max(1e15)])
  .transform((v) => BigInt(v));
const key = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
const country = z.string().regex(/^[A-Z]{2}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = z.object({ from: day.optional(), to: day.optional() });

/** Dates as YYYY-MM-DD, `to` inclusive; defaults to the last 30 days. */
function window(q: { from?: string; to?: string }, now: Date) {
  const to = q.to
    ? new Date(`${q.to}T00:00:00Z`)
    : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const toExclusive = new Date(to.getTime() + 86_400_000);
  const from = q.from
    ? new Date(`${q.from}T00:00:00Z`)
    : new Date(toExclusive.getTime() - 30 * 86_400_000);
  return { from, to: toExclusive };
}

const planBody = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(1000).default(''),
  modules: z.array(z.enum(MODULES)).max(50),
  features: z.array(z.enum(PLAN_FEATURES as unknown as [string, ...string[]])).max(50),
  limits: z.record(
    z.enum(LIMIT_KEYS as unknown as [string, ...string[]]),
    z.number().int().min(0).nullable(),
  ),
  minBilledStudents: z.number().int().min(0).max(1_000_000),
  graceDays: z.number().int().min(0).max(90),
  readOnlyDays: z.number().int().min(0).max(365),
  isPublic: z.boolean(),
  sort: z.number().int().min(0).max(1000).default(0),
});

const addonBody = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(1000).default(''),
  kind: z.enum(['recurring', 'one_time']),
  unitLabel: z.string().trim().min(1).max(50),
  monthlyUsdMinor: minor.nullable().default(null),
  annualUsdMinor: minor.nullable().default(null),
  oneTimeUsdMinor: minor.nullable().default(null),
  grants: z
    .object({
      modules: z.array(z.string().max(50)).max(50).optional(),
      features: z.array(z.string().max(50)).max(50).optional(),
      limits: z.record(z.string().max(50), z.number().int().min(0)).optional(),
      credits: z.record(z.string().max(50), z.number().int().min(0)).optional(),
    })
    .default({}),
  plans: z.array(key).max(20).nullable().default(null),
});

/**
 * Billing administration (ADR 0005 §8): plans and slabs, add-ons, countries and FX,
 * coupons, invoices and credit notes, failed payments, the GST report and revenue
 * analytics.
 */
@Controller('v1/billing')
export class BillingAdminController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly catalogue: CatalogueService,
    private readonly admin: BillingAdminService,
    private readonly fx: FxService,
    private readonly invoices: InvoiceService,
    private readonly analytics: AnalyticsService,
    private readonly clockService: BillingClockService,
    private readonly audit: PlatformAudit,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
  ) {}

  // ------------------------------------------------------------ settings

  @RequirePlatform('platform.billing.view', 'platform.plans.manage', 'platform.settings.manage')
  @Get('settings')
  settings() {
    return this.catalogue.settings();
  }

  @RequirePlatform('platform.settings.manage', 'platform.plans.manage')
  @Post('settings')
  @HttpCode(200)
  updateSettings(@Staff() me: StaffContext, @Body() body: unknown) {
    const p = parse(
      z
        .object({
          trialDays: z.number().int().min(0).max(365),
          defaultPlan: key,
          retryDays: z.array(z.number().int().min(0).max(60)).min(1).max(10),
          trialReminderDays: z.number().int().min(0).max(30),
          overCapNights: z.number().int().min(1).max(60),
          quoteValidHours: z
            .number()
            .int()
            .min(1)
            .max(24 * 14),
        })
        .partial(),
      body,
    );
    return this.admin.updateSettings(p, me);
  }

  // --------------------------------------------------------------- plans

  @RequirePlatform('platform.billing.view', 'platform.plans.manage', 'platform.pricing.manage')
  @Get('plans')
  async plans() {
    const plans = await this.catalogue.plans(true);
    return {
      plans: await Promise.all(
        plans.map(async (p) => ({ ...p, prices: await this.catalogue.prices(p.key) })),
      ),
      modules: MODULES,
      features: PLAN_FEATURES,
      limitKeys: LIMIT_KEYS,
    };
  }

  @RequirePlatform('platform.plans.manage')
  @Post('plans/:key')
  @HttpCode(200)
  savePlan(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    return this.admin.upsertPlan({ key: parse(key, k), ...parse(planBody, body) }, me);
  }

  @RequirePlatform('platform.plans.manage')
  @Post('plans/:key/archive')
  @HttpCode(204)
  async archivePlan(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const { archived } = parse(z.object({ archived: z.boolean() }), body);
    await this.admin.archivePlan(parse(key, k), archived, me);
  }

  @RequirePlatform('platform.pricing.manage')
  @Post('plans/:key/prices')
  @HttpCode(200)
  setPrices(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        cycle: z.enum(['monthly', 'annual']),
        slabs: z
          .array(
            z.object({
              slabMin: z.number().int().min(0),
              slabMax: z.number().int().min(0).nullable(),
              unitUsdMinor: minor.nullable(),
            }),
          )
          .min(1)
          .max(20),
      }),
      body,
    );
    return this.admin.setSlabs(
      parse(key, k),
      b.cycle,
      b.slabs.map((s) => ({ ...s, cycle: b.cycle })),
      me,
    );
  }

  // -------------------------------------------------------------- add-ons

  @RequirePlatform('platform.billing.view', 'platform.plans.manage', 'platform.pricing.manage')
  @Get('addons')
  addons() {
    return this.catalogue.addons();
  }

  @RequirePlatform('platform.plans.manage')
  @Post('addons/:key')
  @HttpCode(204)
  async saveAddon(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    await this.admin.upsertAddon({ key: parse(key, k), ...parse(addonBody, body) }, me);
  }

  @RequirePlatform('platform.plans.manage')
  @Post('addons/:key/archive')
  @HttpCode(204)
  async archiveAddon(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const { archived } = parse(z.object({ archived: z.boolean() }), body);
    await this.admin.archiveAddon(parse(key, k), archived, me);
  }

  // ------------------------------------------------ countries and FX

  @RequirePlatform('platform.billing.view', 'platform.pricing.manage')
  @Get('countries')
  async countries() {
    const countries = await this.catalogue.countries();
    return Promise.all(
      countries.map(async (c) => {
        const rate = await this.fx
          .rateFor(c.currency, this.clock.now(), c.fxSource)
          .then((r) => ({ rate: r.rate, date: r.date, source: r.source }))
          .catch(() => null);
        const overrides = await this.catalogue.overrides(c.country);
        return { ...c, rate, overrides: Object.fromEntries(overrides) };
      }),
    );
  }

  @RequirePlatform('platform.pricing.manage')
  @Post('countries/:country')
  @HttpCode(200)
  updateCountry(@Staff() me: StaffContext, @Param('country') c: string, @Body() body: unknown) {
    const p = parse(
      z
        .object({
          roundingIncrementMinor: minor,
          roundingMode: z.enum(['nearest', 'up', 'down']),
          fxSource: z.enum(['frankfurter', 'manual']),
          active: z.boolean(),
        })
        .partial(),
      body,
    );
    return this.admin.updateCountry(parse(country, c), p, me);
  }

  @RequirePlatform('platform.pricing.manage')
  @Post('countries/:country/overrides')
  @HttpCode(204)
  async setOverride(@Staff() me: StaffContext, @Param('country') c: string, @Body() body: unknown) {
    const b = parse(z.object({ planPriceId: uuid, unitMinor: minor.nullable() }), body);
    await this.admin.setOverride(parse(country, c), b.planPriceId, b.unitMinor, me);
  }

  @RequirePlatform('platform.billing.view', 'platform.pricing.manage')
  @Get('fx')
  async fxRates(@Query() query: unknown) {
    const q = parse(
      z.object({
        currency: z
          .string()
          .regex(/^[A-Z]{3}$/)
          .optional(),
      }),
      query,
    );
    const rows = await this.db
      .selectFrom('platform.fx_rate')
      .select(['id', 'quote', 'rate', 'rate_date', 'source', 'fetched_at', 'created_by'])
      .$if(!!q.currency, (b) => b.where('quote', '=', q.currency!))
      .orderBy('rate_date', 'desc')
      .orderBy('quote')
      .limit(200)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      currency: r.quote,
      rate: r.rate,
      date: r.rate_date.toISOString().slice(0, 10),
      source: r.source,
      fetchedAt: r.fetched_at,
      createdBy: r.created_by,
    }));
  }

  @RequirePlatform('platform.pricing.manage')
  @Post('fx/import')
  @HttpCode(200)
  async importFx(@Staff() me: StaffContext) {
    const r = await this.fx.importDaily();
    await this.audit.record(me, { action: 'billing.fx_imported', metadata: r });
    return r;
  }

  @RequirePlatform('platform.pricing.manage')
  @Post('fx/manual')
  @HttpCode(200)
  async manualFx(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        currency: z.string().regex(/^[A-Z]{3}$/),
        date: day,
        rate: z.string().regex(/^\d{1,10}(\.\d{1,8})?$/),
      }),
      body,
    );
    const id = await this.fx.setManual(b.currency, b.date, b.rate, me.staffId);
    await this.audit.record(me, {
      action: 'billing.fx_manual',
      target: { type: 'fx_rate', id },
      metadata: b,
    });
    return { id };
  }

  // ------------------------------------------------------------ entities

  @RequirePlatform('platform.billing.view', 'platform.settings.manage')
  @Get('entities')
  async entities() {
    const rows = await this.db
      .selectFrom('platform.billing_entity')
      .selectAll()
      .orderBy('key')
      .execute();
    return rows.map((e) => ({
      key: e.key,
      legalName: e.legal_name,
      address: e.address,
      country: e.country,
      stateCode: e.state_code,
      gstin: e.gstin,
      lutArn: e.lut_arn,
      taxId: e.tax_id,
      sacCode: e.sac_code,
      invoicePrefix: e.invoice_prefix,
      creditNotePrefix: e.credit_note_prefix,
    }));
  }

  @RequirePlatform('platform.settings.manage')
  @Post('entities/:key')
  @HttpCode(200)
  updateEntity(@Staff() me: StaffContext, @Param('key') k: string, @Body() body: unknown) {
    const p = parse(
      z
        .object({
          legalName: z.string().trim().min(2).max(200),
          address: z.string().trim().min(5).max(500),
          stateCode: z
            .string()
            .regex(/^\d{2}$/)
            .nullable(),
          gstin: z.string().trim().max(15).nullable(),
          lutArn: z.string().trim().max(30).nullable(),
          taxId: z.string().trim().max(30).nullable(),
          sacCode: z.string().regex(/^\d{6}$/),
        })
        .partial(),
      body,
    );
    return this.admin.updateEntity(parse(key, k), p, me);
  }

  // ------------------------------------------------------------- coupons

  @RequirePlatform('platform.billing.view', 'platform.plans.manage', 'platform.tenants.discount')
  @Get('coupons')
  coupons() {
    return this.admin.listCoupons();
  }

  @RequirePlatform('platform.plans.manage')
  @Post('coupons')
  createCoupon(@Staff() me: StaffContext, @Body() body: unknown) {
    const c = parse(
      z.object({
        code: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9_-]{3,30}$/),
        name: z.string().trim().min(2).max(100),
        kind: z.enum(['percent', 'flat']),
        percentOffBp: z.number().int().min(1).max(10_000).nullable().default(null),
        amountOffUsdMinor: minor.nullable().default(null),
        duration: z.enum(['once', 'repeating', 'forever']),
        durationCycles: z.number().int().min(1).max(36).nullable().default(null),
        plans: z.array(key).max(20).nullable().default(null),
        tenantId: uuid.nullable().default(null),
        campaign: z.string().trim().max(100).nullable().default(null),
        expiresAt: z.coerce.date().nullable().default(null),
        maxRedemptions: z.number().int().min(1).max(1_000_000).nullable().default(null),
      }),
      body,
    );
    return this.admin.createCoupon(c, me);
  }

  @RequirePlatform('platform.plans.manage')
  @Post('coupons/:id/active')
  @HttpCode(204)
  async couponActive(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const { active } = parse(z.object({ active: z.boolean() }), body);
    await this.admin.setCouponActive(parse(uuid, id), active, me);
  }

  // ------------------------------------------------------------ invoices

  @RequirePlatform('platform.billing.view')
  @Get('invoices')
  listInvoices(@Query() query: unknown) {
    const q = parse(
      range.extend({
        tenantId: uuid.optional(),
        status: z.enum(['draft', 'open', 'paid', 'void', 'uncollectible']).optional(),
      }),
      query,
    );
    const w = q.from || q.to ? window(q, this.clock.now()) : null;
    return this.invoices.list({
      tenantId: q.tenantId,
      status: q.status,
      from: w?.from,
      to: w?.to,
      includeDrafts: true,
      limit: 200,
    });
  }

  @RequirePlatform('platform.billing.view')
  @Get('invoices/:id')
  async invoice(@Param('id') id: string) {
    const invoiceId = parse(uuid, id);
    const [view, creditNotes, payments] = await Promise.all([
      this.invoices.view(invoiceId),
      this.admin.creditNotes(invoiceId),
      this.db
        .selectFrom('platform.payment')
        .select([
          'id',
          'gateway',
          'gateway_ref',
          'status',
          'amount_minor',
          'currency',
          'method_label',
          'failure_reason',
          'attempt',
          'created_at',
          'settled_at',
        ])
        .where('invoice_id', '=', invoiceId)
        .orderBy('created_at')
        .execute(),
    ]);
    return {
      ...view,
      creditNotes,
      payments: payments.map((p) => ({
        id: p.id,
        gateway: p.gateway,
        gatewayRef: p.gateway_ref,
        status: p.status,
        amountMinor: p.amount_minor,
        currency: p.currency,
        method: p.method_label,
        failureReason: p.failure_reason,
        attempt: p.attempt,
        createdAt: p.created_at,
        settledAt: p.settled_at,
      })),
    };
  }

  @RequirePlatform('platform.billing.view', 'platform.billing.reports')
  @Get('invoices/:id/validate')
  async validate(@Param('id') id: string) {
    return { problems: await this.invoices.validate(parse(uuid, id)) };
  }

  @RequirePlatform('platform.billing.manage')
  @Post('invoices/:id/credit-notes')
  creditNote(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        taxableMinor: minor.nullable().default(null),
        reason: z.string().trim().min(3).max(500),
        refund: z.boolean().default(false),
      }),
      body,
    );
    return this.admin.creditNote(parse(uuid, id), b, me);
  }

  @RequirePlatform('platform.billing.manage')
  @Post('invoices/:id/retry')
  @HttpCode(200)
  retry(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.admin.retryInvoice(parse(uuid, id), me);
  }

  @RequirePlatform('platform.billing.view')
  @Get('failed-payments')
  failed() {
    return this.admin.failedPayments();
  }

  // -------------------------------------------------- reports and jobs

  @RequirePlatform('platform.billing.reports')
  @Get('reports/gst.csv')
  async gst(@Staff() me: StaffContext, @Query() query: unknown, @Res() res: Response) {
    const w = window(parse(range, query), this.clock.now());
    const csv = await this.admin.gstReportCsv(w.from, w.to);
    await this.audit.record(me, {
      action: 'billing.gst_report_exported',
      metadata: { from: w.from, to: w.to },
    });
    const name = `gst-${w.from.toISOString().slice(0, 10)}-${new Date(w.to.getTime() - 1).toISOString().slice(0, 10)}.csv`;
    res.setHeader('content-type', 'text/csv; charset=utf-8');
    res.setHeader('content-disposition', `attachment; filename="${name}"`);
    res.setHeader('cache-control', 'no-store');
    res.send(`\ufeff${csv}`);
  }

  @RequirePlatform('platform.analytics.view', 'platform.billing.reports')
  @Get('analytics')
  summary(@Query() query: unknown) {
    const w = window(parse(range, query), this.clock.now());
    return this.analytics.summary(w.from, w.to);
  }

  /** Runs the billing clock now (support tooling; it also runs on its own). */
  @RequirePlatform('platform.billing.manage')
  @Post('jobs/tick')
  @HttpCode(200)
  async tick(@Staff() me: StaffContext, @Body() body: unknown) {
    const { daily } = parse(z.object({ daily: z.boolean().default(false) }), body ?? {});
    const r = await this.clockService.tick(this.clock.now(), { daily });
    await this.audit.record(me, { action: 'billing.clock_run', metadata: { daily } });
    return r;
  }
}

/** One tenant's subscription, from the Admin console. */
@Controller('v1/tenants/:id/billing')
export class TenantBillingAdminController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly subscriptions: SubscriptionsService,
    private readonly admin: BillingAdminService,
    private readonly invoices: InvoiceService,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly credits: CreditGrantsService,
  ) {}

  private async tenant(id: string) {
    const tenantId = parse(uuid, id);
    const t = await this.db
      .selectFrom('platform.subscription')
      .select('tenant_id')
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!t) throw notFound('Subscription');
    return tenantId;
  }

  @RequirePlatform('platform.billing.view', 'platform.tenants.trial', 'platform.tenants.discount')
  @Get()
  async overview(@Param('id') id: string) {
    const tenantId = await this.tenant(id);
    const [overview, grants, events, invoices] = await Promise.all([
      this.subscriptions.overview(tenantId),
      this.db
        .selectFrom('platform.complimentary_grant')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('platform.billing_event')
        .select([
          'id',
          'kind',
          'from_state',
          'to_state',
          'reason',
          'metadata',
          'actor_staff_id',
          'at',
        ])
        .where('tenant_id', '=', tenantId)
        .orderBy('id', 'desc')
        .limit(100)
        .execute(),
      this.invoices.list({ tenantId, includeDrafts: true, limit: 50 }),
    ]);
    return {
      ...overview,
      grants: grants.map((g) => ({
        id: g.id,
        startsAt: g.starts_at,
        endsAt: g.ends_at,
        reason: g.reason,
        grantedBy: g.granted_by,
        revokedAt: g.revoked_at,
      })),
      events: events.map((e) => ({
        id: e.id,
        kind: e.kind,
        from: e.from_state,
        to: e.to_state,
        reason: e.reason,
        data: e.metadata,
        staffId: e.actor_staff_id,
        at: e.at,
      })),
      invoices,
    };
  }

  @RequirePlatform('platform.tenants.trial')
  @Post('trial')
  @HttpCode(204)
  async trial(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = await this.tenant(id);
    const { endsAt } = parse(z.object({ endsAt: z.coerce.date() }), body);
    await this.subscriptions.setTrialEnd(tenantId, endsAt, me);
  }

  @RequirePlatform('platform.tenants.trial')
  @Post('complimentary')
  async complimentary(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = await this.tenant(id);
    const b = parse(
      z.object({ endsAt: z.coerce.date().nullable(), reason: z.string().trim().min(3).max(500) }),
      body,
    );
    return this.subscriptions.grantComplimentary(tenantId, b, me);
  }

  @RequirePlatform('platform.tenants.trial')
  @Post('complimentary/:grantId/revoke')
  @HttpCode(204)
  async revoke(
    @Staff() me: StaffContext,
    @Param('id') id: string,
    @Param('grantId') grantId: string,
  ) {
    const tenantId = await this.tenant(id);
    await this.subscriptions.revokeComplimentary(tenantId, parse(uuid, grantId), me);
  }

  @RequirePlatform('platform.tenants.discount')
  @Post('coupon')
  async coupon(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = await this.tenant(id);
    const { code } = parse(z.object({ code: z.string().trim().min(3).max(30) }), body);
    return this.subscriptions.applyCoupon(tenantId, code, me);
  }

  @RequirePlatform('platform.tenants.discount')
  @Post('coupon/remove')
  @HttpCode(204)
  async removeCoupon(@Staff() me: StaffContext, @Param('id') id: string) {
    await this.subscriptions.removeCoupon(await this.tenant(id), me);
  }

  @RequirePlatform('platform.billing.manage')
  @Post('addons')
  @HttpCode(204)
  async addon(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = await this.tenant(id);
    const b = parse(z.object({ addonKey: key, quantity: z.number().int().min(0).max(1000) }), body);
    await this.admin.setTenantAddon(tenantId, b.addonKey, b.quantity, me);
  }

  /** Messaging credits granted or bought, and whether the region has them yet. */
  @RequirePlatform('platform.billing.manage')
  @Get('credits')
  async creditGrants(@Param('id') id: string) {
    return this.credits.list(await this.tenant(id));
  }

  /** Grants SMS or WhatsApp credits with a reason (audited), pushed to the region now. */
  @RequirePlatform('platform.billing.manage')
  @Post('credits')
  @HttpCode(201)
  async grantCredits(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const tenantId = await this.tenant(id);
    const b = parse(
      z.object({
        channel: z.enum(['sms', 'whatsapp']),
        amount: z.number().int().min(1).max(1_000_000),
        reason: z.string().trim().min(3).max(500),
      }),
      body,
    );
    return this.credits.grant(tenantId, b.channel, b.amount, b.reason, me);
  }

  /** Re-evaluates the lifecycle now (for example after fixing data). */
  @RequirePlatform('platform.billing.manage')
  @Post('advance')
  @HttpCode(200)
  async advance(@Param('id') id: string) {
    return { steps: await this.subscriptions.advance(await this.tenant(id), this.clock.now()) };
  }
}
