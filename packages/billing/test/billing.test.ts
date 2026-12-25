import { describe, expect, it } from 'vitest';
import {
  addMonthsUtc,
  billedStudents,
  convertFromUsd,
  convertToUsd,
  couponDiscount,
  financialYear,
  findSlab,
  formatDecimal,
  formatDocumentNumber,
  gstinCheckChar,
  gstLines,
  isValidGstin,
  lifecycleAction,
  type LifecycleFacts,
  localUnitPrice,
  LUT_NOTE,
  mulDivRound,
  nextRetry,
  parseDecimal,
  placeOfSupply,
  type PlanPrice,
  priceSubscription,
  prorate,
  retrySchedule,
  roundToIncrement,
  validateGstInvoice,
  type GstDocument,
} from '../src';

const INR = {
  currency: 'INR',
  rate: '83.12500000',
  roundingIncrementMinor: 100n,
  roundingMode: 'nearest' as const,
};
const USD = {
  currency: 'USD',
  rate: '1',
  roundingIncrementMinor: 1n,
  roundingMode: 'nearest' as const,
};

const PRICES: PlanPrice[] = [
  { id: 'm1', cycle: 'monthly', slabMin: 0, slabMax: 100, unitUsdMinor: 150n },
  { id: 'm2', cycle: 'monthly', slabMin: 101, slabMax: 500, unitUsdMinor: 120n },
  { id: 'm3', cycle: 'monthly', slabMin: 501, slabMax: 2000, unitUsdMinor: 100n },
  { id: 'm4', cycle: 'monthly', slabMin: 2001, slabMax: 5000, unitUsdMinor: 80n },
  { id: 'm5', cycle: 'monthly', slabMin: 5001, slabMax: null, unitUsdMinor: null },
  { id: 'a1', cycle: 'annual', slabMin: 0, slabMax: 500, unitUsdMinor: 1500n },
];

describe('exact arithmetic', () => {
  it('rounds half away from zero', () => {
    expect(mulDivRound(5n, 1n, 2n)).toBe(3n);
    expect(mulDivRound(-5n, 1n, 2n)).toBe(-3n);
    expect(mulDivRound(4n, 1n, 3n)).toBe(1n);
  });
  it('parses and formats decimals without floats', () => {
    expect(parseDecimal('83.125')).toEqual({ units: 83125n, scale: 3 });
    expect(formatDecimal(parseDecimal('83.125'))).toBe('83.12500000');
    expect(formatDecimal(parseDecimal('0.123456789'), 8)).toBe('0.12345679');
    expect(() => parseDecimal('-1')).toThrow();
    expect(() => parseDecimal('1e5')).toThrow();
  });
});

describe('FX and rounding', () => {
  it('converts USD to INR and back at the locked rate', () => {
    expect(convertFromUsd(150n, '83.125', 'INR')).toBe(12469n); // $1.50 → ₹124.69 (124.6875)
    expect(convertToUsd(12469n, '83.125', 'INR')).toBe(150n);
    expect(convertFromUsd(100n, '150.5', 'JPY')).toBe(151n); // $1.00 → ¥151 (0 minor digits)
  });
  it('rounds local prices to clean amounts', () => {
    expect(roundToIncrement(12469n, 100n, 'nearest')).toBe(12500n);
    expect(roundToIncrement(12449n, 100n, 'nearest')).toBe(12400n);
    expect(roundToIncrement(12401n, 1000n, 'up')).toBe(13000n);
    expect(roundToIncrement(12999n, 1000n, 'down')).toBe(12000n);
  });
  it('prefers a country override and never converts USD', () => {
    expect(localUnitPrice(150n, INR)).toBe(12500n);
    expect(localUnitPrice(150n, INR, 9900n)).toBe(9900n);
    expect(localUnitPrice(150n, USD)).toBe(150n);
  });
});

describe('slabs and prices', () => {
  it('uses volume slabs and the plan minimum', () => {
    expect(findSlab(PRICES, 'monthly', 100)?.id).toBe('m1');
    expect(findSlab(PRICES, 'monthly', 101)?.id).toBe('m2');
    expect(findSlab(PRICES, 'monthly', 6000)?.unitUsdMinor).toBeNull();
    expect(billedStudents(3, 10)).toBe(10);
    expect(billedStudents(240, 10)).toBe(240);
  });

  it('prices a subscription with add-ons and a coupon in INR', () => {
    const r = priceSubscription({
      planKey: 'growth',
      planName: 'Growth',
      cycle: 'monthly',
      students: 240,
      prices: PRICES,
      addons: [{ key: 'extra_branch', name: 'Extra branch', quantity: 2, unitUsdMinor: 1000n }],
      country: INR,
      coupon: { kind: 'percent', percentOffBp: 1000 },
    });
    if (!r.ok) throw new Error('expected a price');
    // $1.20 → ₹99.75 → ₹100.00; 240 × ₹100 = ₹24,000. $10 → ₹831.25 → ₹831. 2 × ₹831 = ₹1,662.
    expect(r.lines[0]).toMatchObject({ unitMinor: 10000n, amountMinor: 2400000n });
    expect(r.lines[1]).toMatchObject({ unitMinor: 83100n, amountMinor: 166200n });
    expect(r.recurringMinor).toBe(2566200n);
    expect(r.discountMinor).toBe(256620n);
    expect(r.subtotalMinor).toBe(2309580n);
    expect(r.lines.reduce((s, l) => s + l.amountMinor, 0n)).toBe(r.subtotalMinor);
  });

  it('refuses custom slabs', () => {
    expect(
      priceSubscription({
        planKey: 'growth',
        planName: 'Growth',
        cycle: 'monthly',
        students: 7000,
        prices: PRICES,
        country: USD,
      }),
    ).toEqual({ ok: false, reason: 'custom_pricing' });
  });

  it('caps flat coupons at the amount', () => {
    expect(couponDiscount(500n, { kind: 'flat', amountOffUsdMinor: 1000n }, USD)).toBe(500n);
    expect(couponDiscount(100000n, { kind: 'flat', amountOffUsdMinor: 1000n }, INR)).toBe(83125n);
  });
});

describe('proration and periods', () => {
  const start = new Date('2026-01-01T00:00:00Z');
  const end = new Date('2026-01-31T00:00:00Z');
  it('charges the difference for the rest of the period, never a refund', () => {
    expect(prorate(3000n, 6000n, start, end, new Date('2026-01-16T00:00:00Z'))).toBe(1500n);
    expect(prorate(3000n, 6000n, start, end, end)).toBe(0n);
    expect(prorate(6000n, 3000n, start, end, start)).toBe(0n);
  });
  it('adds months clamped to the month end', () => {
    expect(addMonthsUtc(new Date('2026-01-31T10:00:00Z'), 1).toISOString()).toBe(
      '2026-02-28T10:00:00.000Z',
    );
    expect(addMonthsUtc(new Date('2028-01-31T10:00:00Z'), 1).toISOString()).toBe(
      '2028-02-29T10:00:00.000Z',
    );
    expect(addMonthsUtc(new Date('2026-03-15T00:00:00Z'), 12).toISOString()).toBe(
      '2027-03-15T00:00:00.000Z',
    );
  });
});

describe('GST', () => {
  it('validates GSTIN format, state and checksum', () => {
    expect(gstinCheckChar('27AAPFU0939F1Z')).toBe('V');
    expect(isValidGstin('27AAPFU0939F1ZV')).toBe(true);
    expect(isValidGstin('27aapfu0939f1zv')).toBe(true);
    expect(isValidGstin('27AAPFU0939F1ZW')).toBe(false); // wrong check character
    expect(isValidGstin('25AAPFU0939F1ZV')).toBe(false); // retired state code
    expect(isValidGstin('27AAPFU0939F1Z')).toBe(false);
  });
  it('finds the place of supply from the GSTIN, else the address', () => {
    expect(placeOfSupply({ gstin: '27AAPFU0939F1ZV', stateCode: '29' })).toBe('27');
    expect(placeOfSupply({ stateCode: '29' })).toBe('29');
    expect(placeOfSupply({ stateCode: '25' })).toBeNull();
  });
  it('splits intra-state tax and charges IGST across states', () => {
    expect(gstLines(100000n, '29', '29')).toEqual([
      { kind: 'CGST', rateBp: 900, amountMinor: 9000n, label: 'CGST 9%' },
      { kind: 'SGST', rateBp: 900, amountMinor: 9000n, label: 'SGST 9%' },
    ]);
    expect(gstLines(100000n, '29', '27')).toEqual([
      { kind: 'IGST', rateBp: 1800, amountMinor: 18000n, label: 'IGST 18%' },
    ]);
    expect(gstLines(100000n, '04', '04')[1]!.kind).toBe('UTGST');
  });
});

describe('document numbers and GST invoice validation', () => {
  it('uses the Indian financial year in IST', () => {
    expect(financialYear(new Date('2026-04-01T00:00:00+05:30'))).toBe('2627');
    expect(financialYear(new Date('2026-03-31T23:59:00+05:30'))).toBe('2526');
    expect(financialYear(new Date('2026-03-31T19:00:00Z'))).toBe('2627'); // already 1 April in IST
  });
  it('formats numbers of at most 16 characters', () => {
    expect(formatDocumentNumber('EDS', '2627', 42)).toBe('EDS/2627/000042');
    expect(formatDocumentNumber('ECN1', '2627', 999_999)).toHaveLength(16);
    expect(() => formatDocumentNumber('TOOLONG', '2627', 1)).toThrow();
  });

  const supplier = {
    legalName: 'EduSaaS Technologies Pvt Ltd',
    address: 'Bengaluru, Karnataka',
    gstin: '29AAGCE1234F1Z5',
    stateCode: '29',
    country: 'IN',
  };
  const fixSupplier = { ...supplier, gstin: `29AAGCE1234F1Z${gstinCheckChar('29AAGCE1234F1Z')}` };
  const base = (over: Partial<GstDocument> = {}): GstDocument => ({
    number: 'EDS/2627/000001',
    issuedAt: new Date('2026-06-01T00:00:00Z'),
    regime: 'gst_in',
    currency: 'INR',
    supplier: fixSupplier,
    customer: {
      legalName: 'Greenfield School',
      address: 'Pune, Maharashtra',
      gstin: '27AAPFU0939F1ZV',
      country: 'IN',
    },
    placeOfSupply: '27',
    sac: '997331',
    lines: [
      { description: 'Growth plan', quantity: 240, unitMinor: 10000n, amountMinor: 2400000n },
      { description: 'Discount', quantity: 1, unitMinor: -240000n, amountMinor: -240000n },
    ],
    taxableMinor: 2160000n,
    taxLines: gstLines(2160000n, '29', '27'),
    totalMinor: 2160000n + 388800n,
    ...over,
  });

  it('accepts a correct inter-state invoice', () => {
    expect(supplier.gstin).not.toBe(fixSupplier.gstin); // the made-up one needed its real check character
    expect(validateGstInvoice(base())).toEqual([]);
  });
  it('accepts a correct intra-state invoice for an unregistered customer', () => {
    const doc = base({
      customer: {
        legalName: 'A Tutor',
        address: 'Mysuru, Karnataka',
        stateCode: '29',
        country: 'IN',
      },
      placeOfSupply: '29',
      taxLines: gstLines(2160000n, '29', '29'),
    });
    expect(validateGstInvoice(doc)).toEqual([]);
  });
  it('rejects wrong tax, totals, numbers and place of supply', () => {
    const p = validateGstInvoice(
      base({
        number: 'EDS-INVOICE/2627/000001',
        placeOfSupply: '29',
        taxLines: gstLines(2160000n, '29', '27'),
        totalMinor: 1n,
        sac: '1234',
      }),
    );
    expect(p).toEqual(
      expect.arrayContaining([
        expect.stringContaining('number'),
        expect.stringContaining('place of supply: must be the state of the customer GSTIN'),
        expect.stringContaining('intra-state'),
        expect.stringContaining('total'),
        expect.stringContaining('sac'),
      ]),
    );
  });
  it('validates exports under LUT', () => {
    const doc = base({
      regime: 'export_lut',
      currency: 'USD',
      customer: { legalName: 'Apex Coaching LLC', address: 'New York, NY', country: 'US' },
      placeOfSupply: '96',
      taxLines: [],
      totalMinor: 2160000n,
      lutArn: 'AD290426000123X',
    });
    expect(validateGstInvoice(doc)).toEqual([]);
    expect(validateGstInvoice({ ...doc, lutArn: null })).toEqual([
      expect.stringContaining('LUT ARN'),
    ]);
    expect(LUT_NOTE).toContain('LUT');
  });
});

describe('lifecycle', () => {
  const DAY = 86_400_000;
  const now = new Date('2026-06-10T00:00:00Z');
  const facts = (over: Partial<LifecycleFacts>): LifecycleFacts => ({
    state: 'active',
    trialEndsAt: null,
    currentPeriodEnd: null,
    complimentaryLive: false,
    pastDueSince: null,
    nextRetryAt: null,
    readOnlySince: null,
    graceDays: 14,
    readOnlyDays: 30,
    ...over,
  });

  it('ends trials, renews and ends cancelled periods', () => {
    expect(
      lifecycleAction(facts({ state: 'trialing', trialEndsAt: new Date(now.getTime() - 1) }), now),
    ).toEqual({ kind: 'end_trial' });
    expect(
      lifecycleAction(
        facts({ state: 'trialing', trialEndsAt: new Date(now.getTime() + DAY) }),
        now,
      ),
    ).toEqual({ kind: 'none' });
    expect(lifecycleAction(facts({ currentPeriodEnd: now }), now)).toEqual({ kind: 'renew' });
    expect(lifecycleAction(facts({ state: 'cancelled', currentPeriodEnd: now }), now)).toEqual({
      kind: 'end_cancelled',
    });
  });
  it('retries, then goes read-only after the grace period, then suspended', () => {
    const due = new Date(now.getTime() - 3 * DAY);
    expect(
      lifecycleAction(facts({ state: 'past_due', pastDueSince: due, nextRetryAt: now }), now),
    ).toEqual({ kind: 'retry' });
    expect(
      lifecycleAction(facts({ state: 'past_due', pastDueSince: due, graceDays: 3 }), now),
    ).toEqual({
      kind: 'to_read_only',
      reason: 'grace_ended',
    });
    expect(
      lifecycleAction(
        facts({ state: 'read_only', readOnlySince: new Date(now.getTime() - 30 * DAY) }),
        now,
      ),
    ).toEqual({
      kind: 'suspend',
      reason: 'read_only_ended',
    });
    expect(lifecycleAction(facts({ state: 'suspended' }), now)).toEqual({ kind: 'none' });
  });
  it('lets a complimentary grant win, and ends it to the right state', () => {
    expect(lifecycleAction(facts({ state: 'read_only', complimentaryLive: true }), now)).toEqual({
      kind: 'start_complimentary',
    });
    expect(lifecycleAction(facts({ state: 'complimentary' }), now)).toEqual({
      kind: 'end_complimentary',
      to: 'read_only',
    });
    expect(lifecycleAction(facts({ state: 'complimentary', currentPeriodEnd: now }), now)).toEqual({
      kind: 'end_complimentary',
      to: 'active',
    });
    expect(lifecycleAction(facts({ state: 'deleted', complimentaryLive: true }), now)).toEqual({
      kind: 'none',
    });
  });
  it('schedules retries on day 1, 3 and 7', () => {
    const due = new Date('2026-06-01T00:00:00Z');
    expect(retrySchedule(due).map((d) => d.toISOString().slice(0, 10))).toEqual([
      '2026-06-02',
      '2026-06-04',
      '2026-06-08',
    ]);
    expect(nextRetry(due, new Date('2026-06-02T00:00:00Z'))?.toISOString().slice(0, 10)).toBe(
      '2026-06-04',
    );
    expect(nextRetry(due, new Date('2026-06-08T00:00:00Z'))).toBeNull();
  });
});
