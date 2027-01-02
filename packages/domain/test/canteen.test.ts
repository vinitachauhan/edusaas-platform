import { describe, expect, it } from 'vitest';
import {
  CANTEEN_ALLERGIES,
  CANTEEN_CONTAINS,
  controlRefusals,
  defaultOfflineAllowanceMinor,
  dietConflicts,
  isLowBalance,
  offlineOutcome,
  preorderOpen,
  saleLine,
  saleTotals,
} from '../src/index';

const none = { allergies: [], diets: [] };

describe('canteen diet check', () => {
  it('allergies are a subset of what items can contain', () => {
    for (const a of CANTEEN_ALLERGIES) expect(CANTEEN_CONTAINS).toContain(a);
  });

  it('flags an allergen the item contains', () => {
    const c = dietConflicts(
      { foodType: 'veg', contains: ['peanut', 'gluten'] },
      { allergies: ['peanut'], diets: [] },
    );
    expect(c).toEqual([{ kind: 'allergy', code: 'peanut', because: 'peanut' }]);
  });

  it('applies each diet', () => {
    const veg = (foodType: 'veg' | 'egg' | 'non_veg', contains: string[], diet: string) =>
      dietConflicts({ foodType, contains }, { allergies: [], diets: [diet] }).length > 0;
    expect(veg('egg', ['egg'], 'veg')).toBe(true);
    expect(veg('non_veg', ['meat'], 'veg')).toBe(true);
    expect(veg('veg', ['milk'], 'veg')).toBe(false);
    expect(veg('veg', ['milk'], 'vegan')).toBe(true);
    expect(veg('veg', ['onion_garlic'], 'jain')).toBe(true);
    expect(veg('veg', ['root_vegetables'], 'jain')).toBe(true);
    expect(veg('veg', ['gluten'], 'jain')).toBe(false);
    expect(veg('non_veg', ['meat'], 'halal')).toBe(false);
    expect(veg('non_veg', ['pork'], 'halal')).toBe(true);
    expect(veg('non_veg', ['beef'], 'no_beef')).toBe(true);
    expect(veg('non_veg', ['meat'], 'no_beef')).toBe(false);
    expect(veg('non_veg', ['pork'], 'no_pork')).toBe(true);
    expect(veg('veg', ['egg'], 'egg_free')).toBe(true);
    expect(veg('egg', [], 'egg_free')).toBe(true);
  });

  it('never flags things that are not food, or people with no restrictions', () => {
    expect(
      dietConflicts(
        { foodType: 'not_food', contains: [] },
        { allergies: ['milk'], diets: ['jain'] },
      ),
    ).toEqual([]);
    expect(dietConflicts({ foodType: 'non_veg', contains: ['pork', 'peanut'] }, none)).toEqual([]);
  });
});

describe('canteen totals', () => {
  it('multiplies and takes tax out of the price', () => {
    expect(saleLine({ quantity: 2, unitPriceMinor: 5000n, taxRateBp: 0 })).toEqual({
      amountMinor: 10000n,
      taxMinor: 0n,
    });
    // 5% inside Rs 105.00: Rs 5.00 is tax.
    expect(saleLine({ quantity: 1, unitPriceMinor: 10500n, taxRateBp: 500 }).taxMinor).toBe(500n);
    const t = saleTotals([
      { quantity: 1, unitPriceMinor: 10500n, taxRateBp: 500 },
      { quantity: 3, unitPriceMinor: 1000n, taxRateBp: 0 },
    ]);
    expect(t.totalMinor).toBe(13500n);
    expect(t.taxMinor).toBe(500n);
  });

  it('refuses bad lines', () => {
    expect(() => saleTotals([])).toThrow(/at least one/);
    expect(() => saleLine({ quantity: 0, unitPriceMinor: 1n, taxRateBp: 0 })).toThrow();
    expect(() => saleLine({ quantity: 1.5, unitPriceMinor: 1n, taxRateBp: 0 })).toThrow();
    expect(() => saleLine({ quantity: 1, unitPriceMinor: -1n, taxRateBp: 0 })).toThrow();
    expect(() => saleLine({ quantity: 1, unitPriceMinor: 1n, taxRateBp: 10001 })).toThrow();
  });
});

describe('canteen wallet rules', () => {
  const controls = {
    dailyLimitMinor: 20000n,
    blockedCategories: ['Drinks'],
    blockedItemIds: ['i2'],
  };

  it('applies parent controls', () => {
    const items = [
      { itemId: 'i1', category: 'Drinks' },
      { itemId: 'i2', category: 'Snacks' },
      { itemId: 'i3', category: 'Meals' },
    ];
    const r = controlRefusals(controls, items, 15000n, 6000n);
    expect(r.map((x) => x.kind)).toEqual(['blocked_category', 'blocked_item', 'daily_limit']);
    expect(controlRefusals(controls, [items[2]!], 15000n, 5000n)).toEqual([]);
    expect(
      controlRefusals(
        { dailyLimitMinor: null, blockedCategories: [], blockedItemIds: [] },
        items,
        0n,
        10n ** 9n,
      ),
    ).toEqual([]);
  });

  it('caps offline sales at the allowance, then records them unpaid', () => {
    expect(defaultOfflineAllowanceMinor('INR')).toBe(10000n);
    expect(defaultOfflineAllowanceMinor('usd')).toBe(500n);
    expect(offlineOutcome(5000n, 15000n, 10000n)).toBe('wallet');
    expect(offlineOutcome(5000n, 15001n, 10000n)).toBe('unpaid');
    expect(offlineOutcome(-10000n, 1n, 10000n)).toBe('unpaid');
  });

  it('knows a low balance and when pre-orders close', () => {
    expect(isLowBalance(5000n, 5000n)).toBe(true);
    expect(isLowBalance(5001n, 5000n)).toBe(false);
    expect(isLowBalance(-1n, 0n)).toBe(false);
    const now = new Date('2027-01-05T03:00:00Z');
    expect(
      preorderOpen({ preorderCutoffAt: new Date('2027-01-05T04:00:00Z'), closedAt: null }, now),
    ).toBe(true);
    expect(
      preorderOpen({ preorderCutoffAt: new Date('2027-01-05T02:00:00Z'), closedAt: null }, now),
    ).toBe(false);
    expect(preorderOpen({ preorderCutoffAt: null, closedAt: null }, now)).toBe(false);
    expect(
      preorderOpen({ preorderCutoffAt: new Date('2027-01-06T00:00:00Z'), closedAt: now }, now),
    ).toBe(false);
  });
});
