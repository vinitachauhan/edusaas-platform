import { Inject, Injectable } from '@nestjs/common';
import { badRequest, notFound } from '@edusaas/http';
import type { PlanPrice, RoundingMode } from '@edusaas/billing';
import type { Limits } from '@edusaas/entitlements';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

export const big = (v: string | number | bigint | null | undefined): bigint =>
  v === null || v === undefined ? 0n : BigInt(v);
export const bigOrNull = (v: string | number | bigint | null | undefined): bigint | null =>
  v === null || v === undefined ? null : BigInt(v);

export interface BillingSettings {
  trialDays: number;
  defaultPlan: string;
  retryDays: number[];
  trialReminderDays: number;
  overCapNights: number;
  quoteValidHours: number;
}

export const SETTING_KEYS = {
  trialDays: 'trial_days',
  defaultPlan: 'default_plan',
  retryDays: 'dunning_retry_days',
  trialReminderDays: 'trial_reminder_days',
  overCapNights: 'over_cap_nights',
  quoteValidHours: 'quote_valid_hours',
} as const;

export interface PlanRow {
  key: string;
  name: string;
  description: string;
  modules: string[];
  features: string[];
  limits: Limits;
  minBilledStudents: number;
  graceDays: number;
  readOnlyDays: number;
  isPublic: boolean;
  sort: number;
  archived: boolean;
}

export interface CountryRow {
  country: string;
  name: string;
  currency: string;
  region: 'in' | 'us';
  gateway: 'razorpay' | 'stripe';
  entityKey: string;
  taxRegime: 'gst_in' | 'us_sales_tax' | 'export_lut' | 'none';
  fxSource: 'frankfurter' | 'manual';
  roundingIncrementMinor: bigint;
  roundingMode: RoundingMode;
  active: boolean;
}

export interface AddonRow {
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
  archived: boolean;
}

const LIMIT_DEFAULT: Limits = { students: null, staff: null, branches: null, storage_gb: null };

/** Plans, prices, add-ons, countries and settings: everything the Super Admin edits without a release. */
@Injectable()
export class CatalogueService {
  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  async settings(): Promise<BillingSettings> {
    const rows = await this.db
      .selectFrom('platform.billing_setting')
      .select(['key', 'value'])
      .execute();
    const v = Object.fromEntries(rows.map((r) => [r.key, r.value])) as Record<string, unknown>;
    return {
      trialDays: Number(v.trial_days ?? 21),
      defaultPlan: String(v.default_plan ?? 'growth'),
      retryDays: Array.isArray(v.dunning_retry_days)
        ? (v.dunning_retry_days as number[]).map(Number)
        : [1, 3, 7],
      trialReminderDays: Number(v.trial_reminder_days ?? 3),
      overCapNights: Number(v.over_cap_nights ?? 7),
      quoteValidHours: Number(v.quote_valid_hours ?? 24),
    };
  }

  static planFrom(r: {
    key: string;
    name: string;
    description: string;
    modules: string[];
    features: string[];
    limits: Record<string, number | null>;
    min_billed_students: number;
    grace_days: number;
    read_only_days: number;
    is_public: boolean;
    sort: number;
    archived_at: Date | null;
  }): PlanRow {
    return {
      key: r.key,
      name: r.name,
      description: r.description,
      modules: r.modules,
      features: r.features,
      limits: { ...LIMIT_DEFAULT, ...(r.limits as Partial<Limits>) },
      minBilledStudents: r.min_billed_students,
      graceDays: r.grace_days,
      readOnlyDays: r.read_only_days,
      isPublic: r.is_public,
      sort: r.sort,
      archived: r.archived_at !== null,
    };
  }

  async plans(includeArchived = false): Promise<PlanRow[]> {
    const rows = await this.db
      .selectFrom('platform.plan')
      .selectAll()
      .$if(!includeArchived, (q) => q.where('archived_at', 'is', null))
      .orderBy('sort')
      .orderBy('key')
      .execute();
    return rows.map(CatalogueService.planFrom);
  }

  async plan(key: string): Promise<PlanRow> {
    const r = await this.db
      .selectFrom('platform.plan')
      .selectAll()
      .where('key', '=', key)
      .executeTakeFirst();
    if (!r) throw notFound('Plan');
    return CatalogueService.planFrom(r);
  }

  async prices(planKey: string): Promise<PlanPrice[]> {
    const rows = await this.db
      .selectFrom('platform.plan_price')
      .select(['id', 'cycle', 'slab_min', 'slab_max', 'unit_usd_minor'])
      .where('plan_key', '=', planKey)
      .orderBy('cycle')
      .orderBy('slab_min')
      .execute();
    return rows.map((r) => ({
      id: r.id,
      cycle: r.cycle,
      slabMin: r.slab_min,
      slabMax: r.slab_max,
      unitUsdMinor: bigOrNull(r.unit_usd_minor),
    }));
  }

  static addonFrom(r: {
    key: string;
    name: string;
    description: string;
    kind: 'recurring' | 'one_time';
    unit_label: string;
    monthly_usd_minor: string | null;
    annual_usd_minor: string | null;
    one_time_usd_minor: string | null;
    grants: AddonRow['grants'];
    plans: string[] | null;
    archived_at: Date | null;
  }): AddonRow {
    return {
      key: r.key,
      name: r.name,
      description: r.description,
      kind: r.kind,
      unitLabel: r.unit_label,
      monthlyUsdMinor: bigOrNull(r.monthly_usd_minor),
      annualUsdMinor: bigOrNull(r.annual_usd_minor),
      oneTimeUsdMinor: bigOrNull(r.one_time_usd_minor),
      grants: r.grants,
      plans: r.plans,
      archived: r.archived_at !== null,
    };
  }

  async addons(): Promise<AddonRow[]> {
    const rows = await this.db.selectFrom('platform.addon').selectAll().orderBy('key').execute();
    return rows.map(CatalogueService.addonFrom);
  }

  static countryFrom(r: {
    country: string;
    name: string;
    currency: string;
    region: 'in' | 'us';
    gateway: 'razorpay' | 'stripe';
    billing_entity_key: string;
    tax_regime: CountryRow['taxRegime'];
    fx_source: 'frankfurter' | 'manual';
    rounding_increment_minor: string;
    rounding_mode: RoundingMode;
    active: boolean;
  }): CountryRow {
    return {
      country: r.country,
      name: r.name,
      currency: r.currency,
      region: r.region,
      gateway: r.gateway,
      entityKey: r.billing_entity_key,
      taxRegime: r.tax_regime,
      fxSource: r.fx_source,
      roundingIncrementMinor: big(r.rounding_increment_minor),
      roundingMode: r.rounding_mode,
      active: r.active,
    };
  }

  async countries(): Promise<CountryRow[]> {
    const rows = await this.db
      .selectFrom('platform.country_profile')
      .selectAll()
      .orderBy('country')
      .execute();
    return rows.map(CatalogueService.countryFrom);
  }

  /** The profile billing a tenant in `country`; unknown countries fall back to the US profile (Stripe, USD). */
  async countryFor(country: string): Promise<CountryRow> {
    const r =
      (await this.db
        .selectFrom('platform.country_profile')
        .selectAll()
        .where('country', '=', country)
        .where('active', '=', true)
        .executeTakeFirst()) ??
      (await this.db
        .selectFrom('platform.country_profile')
        .selectAll()
        .where('country', '=', 'US')
        .executeTakeFirst());
    if (!r) throw badRequest('country_not_supported', 'Billing is not set up for this country');
    return CatalogueService.countryFrom(r);
  }

  async isSupportedCountry(country: string): Promise<boolean> {
    return !!(await this.db
      .selectFrom('platform.country_profile')
      .select('country')
      .where('country', '=', country)
      .where('active', '=', true)
      .executeTakeFirst());
  }

  async entity(key: string) {
    const e = await this.db
      .selectFrom('platform.billing_entity')
      .selectAll()
      .where('key', '=', key)
      .executeTakeFirst();
    if (!e) throw notFound('Billing entity');
    return e;
  }

  async overrides(country: string): Promise<Map<string, bigint>> {
    const rows = await this.db
      .selectFrom('platform.country_price_override')
      .select(['plan_price_id', 'unit_minor'])
      .where('country', '=', country)
      .execute();
    return new Map(rows.map((r) => [r.plan_price_id, big(r.unit_minor)]));
  }
}
