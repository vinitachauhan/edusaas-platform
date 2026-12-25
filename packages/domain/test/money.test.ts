import { describe, expect, it } from 'vitest';
import {
  addMoney,
  allocateEvenly,
  formatMoney,
  minorDigits,
  money,
  subtractMoney,
} from '../src/index';

describe('money', () => {
  it('knows minor digits per currency', () => {
    expect(minorDigits('INR')).toBe(2);
    expect(minorDigits('usd')).toBe(2);
    expect(minorDigits('JPY')).toBe(0);
  });

  it('refuses to mix currencies', () => {
    expect(() => addMoney(money(100, 'INR'), money(100, 'USD'))).toThrow(/mismatch/);
  });

  it('adds and subtracts exactly', () => {
    expect(addMoney(money(10, 'INR'), money(20, 'INR')).amountMinor).toBe(30n);
    expect(subtractMoney(money(10, 'INR'), money(20, 'INR')).amountMinor).toBe(-10n);
  });

  it('allocates instalments that sum to the total', () => {
    const parts = allocateEvenly(money(100_00, 'INR'), 3);
    expect(parts.map((p) => p.amountMinor)).toEqual([3334n, 3333n, 3333n]);
    expect(parts.reduce((s, p) => s + p.amountMinor, 0n)).toBe(100_00n);
  });

  it('formats in the tenant locale', () => {
    expect(formatMoney(money(1_234_567_89n, 'INR'), 'en-IN')).toBe('₹12,34,567.89');
    expect(formatMoney(money(-1050, 'USD'), 'en-US')).toBe('-$10.50');
  });

  it('rejects unsafe numbers and bad codes', () => {
    expect(() => money(0.5, 'INR')).toThrow();
    expect(() => money(1, 'RUPEE')).toThrow();
  });
});
