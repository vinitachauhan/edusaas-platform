import { type CountryPricing, convertFromUsd, localUnitPrice } from './fx';
import { mulDivRound, percentOf } from './math';

export type Cycle = 'monthly' | 'annual';
export const CYCLES: readonly Cycle[] = ['monthly', 'annual'];

export interface PlanPrice {
  id: string;
  cycle: Cycle;
  slabMin: number;
  /** null: open-ended slab. */
  slabMax: number | null;
  /** USD cents per student per cycle; null means "custom, talk to sales". */
  unitUsdMinor: bigint | null;
}

/** The volume slab containing `students` (Q2): one per-student price for every student. */
export function findSlab(
  prices: readonly PlanPrice[],
  cycle: Cycle,
  students: number,
): PlanPrice | null {
  return (
    prices.find(
      (p) =>
        p.cycle === cycle && students >= p.slabMin && (p.slabMax === null || students <= p.slabMax),
    ) ?? null
  );
}

/** Q1: billed on the count at invoice date, never below the plan's minimum. */
export function billedStudents(activeStudents: number, minimum: number): number {
  return Math.max(activeStudents, minimum, 0);
}

export interface Coupon {
  kind: 'percent' | 'flat';
  /** Basis points for percent coupons: 1500 = 15%. */
  percentOffBp?: number | null;
  /** USD cents for flat coupons, converted at the document's rate. */
  amountOffUsdMinor?: bigint | null;
}

export interface PriceLine {
  kind: 'plan' | 'addon' | 'proration' | 'discount';
  code: string;
  description: string;
  quantity: number;
  unitMinor: bigint;
  amountMinor: bigint;
  /** USD unit before conversion, kept for audit. */
  unitUsdMinor: bigint | null;
}

export interface AddonInput {
  key: string;
  name: string;
  quantity: number;
  unitUsdMinor: bigint;
}

export interface PriceInput {
  planKey: string;
  planName: string;
  cycle: Cycle;
  students: number;
  prices: readonly PlanPrice[];
  addons?: readonly AddonInput[];
  country: CountryPricing;
  /** priceId → fixed local unit price for this country. */
  overrides?: ReadonlyMap<string, bigint>;
  coupon?: Coupon | null;
}

export type PriceResult =
  | {
      ok: true;
      slab: PlanPrice;
      lines: PriceLine[];
      /** Recurring amount before discount (proration base). */
      recurringMinor: bigint;
      discountMinor: bigint;
      /** Taxable value: lines after discount. */
      subtotalMinor: bigint;
    }
  | { ok: false; reason: 'custom_pricing' };

/** The recurring charge for one cycle, in local currency, before tax. */
export function priceSubscription(i: PriceInput): PriceResult {
  const slab = findSlab(i.prices, i.cycle, i.students);
  if (!slab || slab.unitUsdMinor === null) return { ok: false, reason: 'custom_pricing' };
  const unit = localUnitPrice(slab.unitUsdMinor, i.country, i.overrides?.get(slab.id));
  const lines: PriceLine[] = [
    {
      kind: 'plan',
      code: i.planKey,
      description: `${i.planName} plan, ${i.cycle}, ${i.students} student${i.students === 1 ? '' : 's'}`,
      quantity: i.students,
      unitMinor: unit,
      amountMinor: unit * BigInt(i.students),
      unitUsdMinor: slab.unitUsdMinor,
    },
  ];
  for (const a of i.addons ?? []) {
    if (a.quantity <= 0) continue;
    const u = localUnitPrice(a.unitUsdMinor, i.country);
    lines.push({
      kind: 'addon',
      code: a.key,
      description: `${a.name}, ${i.cycle}`,
      quantity: a.quantity,
      unitMinor: u,
      amountMinor: u * BigInt(a.quantity),
      unitUsdMinor: a.unitUsdMinor,
    });
  }
  const recurring = lines.reduce((s, l) => s + l.amountMinor, 0n);
  const discount = couponDiscount(recurring, i.coupon ?? null, i.country);
  if (discount > 0n) {
    lines.push({
      kind: 'discount',
      code: 'coupon',
      description: 'Discount',
      quantity: 1,
      unitMinor: -discount,
      amountMinor: -discount,
      unitUsdMinor: null,
    });
  }
  return {
    ok: true,
    slab,
    lines,
    recurringMinor: recurring,
    discountMinor: discount,
    subtotalMinor: recurring - discount,
  };
}

/** Never more than the amount it applies to. */
export function couponDiscount(
  amount: bigint,
  coupon: Coupon | null,
  country: CountryPricing,
): bigint {
  if (!coupon || amount <= 0n) return 0n;
  let d = 0n;
  if (coupon.kind === 'percent') d = percentOf(amount, coupon.percentOffBp ?? 0);
  else if (coupon.amountOffUsdMinor)
    d =
      country.currency === 'USD'
        ? coupon.amountOffUsdMinor
        : convertFromUsd(coupon.amountOffUsdMinor, country.rate, country.currency);
  return d > amount ? amount : d < 0n ? 0n : d;
}

/**
 * Mid-cycle upgrade (ADR 0005 §4): (new − old) × remaining ÷ period, at the
 * period's locked rate. Never negative: downgrades wait for renewal.
 */
export function prorate(
  oldRecurringMinor: bigint,
  newRecurringMinor: bigint,
  periodStart: Date,
  periodEnd: Date,
  at: Date,
): bigint {
  const total = BigInt(
    Math.max(0, Math.floor((periodEnd.getTime() - periodStart.getTime()) / 1000)),
  );
  const left = BigInt(
    Math.max(
      0,
      Math.floor((periodEnd.getTime() - Math.max(at.getTime(), periodStart.getTime())) / 1000),
    ),
  );
  if (total === 0n || newRecurringMinor <= oldRecurringMinor) return 0n;
  return mulDivRound(newRecurringMinor - oldRecurringMinor, left, total);
}

/** Adds whole months in UTC, clamping to the month's end (31 Jan + 1 month = 28/29 Feb). */
export function addMonthsUtc(d: Date, months: number): Date {
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const lastDay = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), lastDay));
  return target;
}

export function periodEnd(start: Date, cycle: Cycle): Date {
  return addMonthsUtc(start, cycle === 'annual' ? 12 : 1);
}

/** Monthly-normalised recurring amount (MRR contribution). */
export function monthlyEquivalent(amount: bigint, cycle: Cycle): bigint {
  return cycle === 'annual' ? mulDivRound(amount, 1n, 12n) : amount;
}
