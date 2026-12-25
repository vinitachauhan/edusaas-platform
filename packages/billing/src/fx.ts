import { minorDigits } from '@edusaas/domain';
import { mulDivCeil, mulDivRound, parseDecimal } from './math';

/**
 * Currency rules (requirements draft "Currency rules", ADR 0005 §3): the USD price
 * list is the only one maintained; local prices are converted at a locked rate and
 * rounded to clean amounts per country.
 */

export type RoundingMode = 'nearest' | 'up' | 'down';

/** USD minor units → `currency` minor units at `rate` (units of currency per 1 USD), half-up. */
export function convertFromUsd(usdMinor: bigint, rate: string, currency: string): bigint {
  const r = parseDecimal(rate);
  const shift = minorDigits(currency) - minorDigits('USD');
  const num = shift >= 0 ? r.units * 10n ** BigInt(shift) : r.units;
  const den = 10n ** BigInt(r.scale) * (shift < 0 ? 10n ** BigInt(-shift) : 1n);
  return mulDivRound(usdMinor, num, den);
}

/** `currency` minor units → USD minor units (platform reports), half-up. */
export function convertToUsd(localMinor: bigint, rate: string, currency: string): bigint {
  const r = parseDecimal(rate);
  if (r.units === 0n) throw new RangeError('Rate must be positive');
  const shift = minorDigits(currency) - minorDigits('USD');
  const num = 10n ** BigInt(r.scale) * (shift < 0 ? 10n ** BigInt(-shift) : 1n);
  const den = r.units * (shift > 0 ? 10n ** BigInt(shift) : 1n);
  return mulDivRound(localMinor, num, den);
}

/** Rounds to a multiple of `increment` minor units (₹10 = 1000 paise). */
export function roundToIncrement(amount: bigint, increment: bigint, mode: RoundingMode): bigint {
  if (increment <= 1n) return amount;
  if (mode === 'nearest') return mulDivRound(amount, 1n, increment) * increment;
  if (mode === 'up') return mulDivCeil(amount, 1n, increment) * increment;
  return (amount / increment) * increment;
}

export interface CountryPricing {
  currency: string;
  /** Units of `currency` per 1 USD, as locked for this document. */
  rate: string;
  roundingIncrementMinor: bigint;
  roundingMode: RoundingMode;
}

/**
 * A USD unit price in local currency: a country override wins; otherwise convert
 * and round. USD itself is never converted.
 */
export function localUnitPrice(
  usdUnitMinor: bigint,
  country: CountryPricing,
  overrideMinor?: bigint | null,
): bigint {
  if (overrideMinor !== undefined && overrideMinor !== null) return overrideMinor;
  if (country.currency === 'USD') return usdUnitMinor;
  return roundToIncrement(
    convertFromUsd(usdUnitMinor, country.rate, country.currency),
    country.roundingIncrementMinor,
    country.roundingMode,
  );
}
