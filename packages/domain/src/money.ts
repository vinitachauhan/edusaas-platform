/**
 * Money is always held as an integer count of minor units (paise, cents) with an
 * ISO 4217 currency code. Floats are never used for amounts (IMPLEMENTATION_PLAN §4.6).
 */
export interface Money {
  readonly amountMinor: bigint;
  readonly currency: string;
}

const MINOR_DIGITS_CACHE = new Map<string, number>();

/** Number of minor-unit digits for a currency (INR 2, USD 2, JPY 0, KWD 3). */
export function minorDigits(currency: string): number {
  const code = normaliseCurrency(currency);
  let digits = MINOR_DIGITS_CACHE.get(code);
  if (digits === undefined) {
    digits =
      new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
        .maximumFractionDigits ?? 2;
    MINOR_DIGITS_CACHE.set(code, digits);
  }
  return digits;
}

export function normaliseCurrency(currency: string): string {
  const code = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new RangeError(`Invalid currency code: ${currency}`);
  return code;
}

export function money(amountMinor: bigint | number, currency: string): Money {
  if (typeof amountMinor === 'number' && !Number.isSafeInteger(amountMinor)) {
    throw new RangeError('Minor-unit amounts must be safe integers');
  }
  return { amountMinor: BigInt(amountMinor), currency: normaliseCurrency(currency) };
}

function assertSameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new TypeError(`Currency mismatch: ${a.currency} vs ${b.currency}`);
  }
}

export function addMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amountMinor: a.amountMinor + b.amountMinor, currency: a.currency };
}

export function subtractMoney(a: Money, b: Money): Money {
  assertSameCurrency(a, b);
  return { amountMinor: a.amountMinor - b.amountMinor, currency: a.currency };
}

/**
 * Split an amount into n parts that sum exactly to the original (instalments).
 * Leftover minor units go to the first parts.
 */
export function allocateEvenly(total: Money, parts: number): Money[] {
  if (!Number.isInteger(parts) || parts < 1)
    throw new RangeError('parts must be a positive integer');
  const n = BigInt(parts);
  const base = total.amountMinor / n;
  const remainder = total.amountMinor % n;
  return Array.from({ length: parts }, (_, i) =>
    money(base + (BigInt(i) < remainder ? 1n : 0n), total.currency),
  );
}

/** Format for display in a locale, for example formatMoney(money(123450n, 'INR'), 'en-IN') → "₹1,234.50". */
export function formatMoney(m: Money, locale: string): string {
  const digits = minorDigits(m.currency);
  const negative = m.amountMinor < 0n;
  const abs = negative ? -m.amountMinor : m.amountMinor;
  const scale = 10n ** BigInt(digits);
  const whole = abs / scale;
  const frac = abs % scale;
  const decimal = digits > 0 ? `${whole}.${frac.toString().padStart(digits, '0')}` : `${whole}`;
  const fmt = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: m.currency,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  // Intl accepts decimal strings, which keeps precision for large amounts.
  return fmt.format((negative ? `-${decimal}` : decimal) as unknown as number);
}
