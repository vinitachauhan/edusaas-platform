/**
 * Exact integer arithmetic for money. Amounts are bigint minor units; rates are
 * decimal strings. Nothing here uses floating point.
 */

/** a × num ÷ den, rounded half away from zero. */
export function mulDivRound(a: bigint, num: bigint, den: bigint): bigint {
  if (den === 0n) throw new RangeError('Division by zero');
  if (den < 0n) return mulDivRound(-a, num, -den);
  const p = a * num;
  const negative = p < 0n;
  const abs = negative ? -p : p;
  const q = (abs * 2n + den) / (den * 2n);
  return negative ? -q : q;
}

/** a × num ÷ den, rounded toward +∞ (for "round up" rules). */
export function mulDivCeil(a: bigint, num: bigint, den: bigint): bigint {
  const p = a * num;
  const q = p / den;
  return p % den === 0n || p < 0n ? q : q + 1n;
}

export interface Decimal {
  /** The digits without the point: "83.125" → 83125n. */
  readonly units: bigint;
  /** Digits after the point: "83.125" → 3. */
  readonly scale: number;
}

const DECIMAL = /^(\d{1,12})(?:\.(\d{1,12}))?$/;

/** Parses a non-negative decimal such as an FX rate ("83.12345678"). */
export function parseDecimal(value: string): Decimal {
  const m = DECIMAL.exec(value.trim());
  if (!m) throw new RangeError(`Not a decimal: ${value}`);
  const frac = m[2] ?? '';
  return { units: BigInt(m[1]! + frac), scale: frac.length };
}

/** Canonical form with a fixed number of decimals (for storage and display). */
export function formatDecimal(d: Decimal, decimals = 8): string {
  const scaled =
    decimals >= d.scale
      ? d.units * 10n ** BigInt(decimals - d.scale)
      : mulDivRound(d.units, 1n, 10n ** BigInt(d.scale - decimals));
  const s = scaled.toString().padStart(decimals + 1, '0');
  return decimals ? `${s.slice(0, -decimals)}.${s.slice(-decimals)}` : s;
}

export function isPositiveDecimal(value: string): boolean {
  try {
    return parseDecimal(value).units > 0n;
  } catch {
    return false;
  }
}

/** Basis points: 1800 = 18%. */
export function percentOf(amount: bigint, basisPoints: number): bigint {
  return mulDivRound(amount, BigInt(basisPoints), 10_000n);
}
