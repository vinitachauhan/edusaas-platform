/**
 * Canteen rules (Phase 14, ADR 0016): what an item contains against a person's
 * allergies and diet, sale totals with tax inside the price, wallet controls set by
 * parents, and what happens to a sale made while the counter was offline (D15).
 * The lists are kept in step with the Phase 14 region migration's checks.
 */

export const CANTEEN_CONTAINS = [
  'peanut',
  'tree_nut',
  'milk',
  'egg',
  'gluten',
  'soy',
  'fish',
  'shellfish',
  'sesame',
  'mustard',
  'meat',
  'beef',
  'pork',
  'onion_garlic',
  'root_vegetables',
  'alcohol',
] as const;
export type CanteenContains = (typeof CANTEEN_CONTAINS)[number];

/** The allergens a student record can carry: the first ten of CANTEEN_CONTAINS. */
export const CANTEEN_ALLERGIES = [
  'peanut',
  'tree_nut',
  'milk',
  'egg',
  'gluten',
  'soy',
  'fish',
  'shellfish',
  'sesame',
  'mustard',
] as const;
export type CanteenAllergy = (typeof CANTEEN_ALLERGIES)[number];

export const CANTEEN_DIETS = [
  'veg',
  'vegan',
  'jain',
  'halal',
  'no_beef',
  'no_pork',
  'egg_free',
] as const;
export type CanteenDiet = (typeof CANTEEN_DIETS)[number];

export const CANTEEN_FOOD_TYPES = ['veg', 'egg', 'non_veg', 'not_food'] as const;
export type CanteenFoodType = (typeof CANTEEN_FOOD_TYPES)[number];

export const CANTEEN_SLOTS = ['breakfast', 'morning_break', 'lunch', 'evening', 'dinner'] as const;
export type CanteenSlot = (typeof CANTEEN_SLOTS)[number];

export const CANTEEN_TOPUP_METHODS = ['cash', 'upi', 'card', 'bank_transfer'] as const;
export type CanteenTopupMethod = (typeof CANTEEN_TOPUP_METHODS)[number];

export interface CanteenItemFacts {
  foodType: CanteenFoodType;
  contains: readonly string[];
}

export interface DietProfile {
  allergies: readonly string[];
  diets: readonly string[];
}

export interface DietConflict {
  kind: 'allergy' | 'diet';
  /** The allergy or diet that clashes, e.g. 'peanut' or 'jain'. */
  code: string;
  /** What in the item clashes, e.g. 'peanut' or 'non_veg'. */
  because: string;
}

/** What makes an item unsuitable for each diet. Halal is kept to what the item record can say. */
const DIET_RULES: Record<
  CanteenDiet,
  { foodTypes: readonly string[]; contains: readonly string[] }
> = {
  veg: { foodTypes: ['non_veg', 'egg'], contains: ['meat', 'beef', 'pork', 'fish', 'shellfish'] },
  vegan: {
    foodTypes: ['non_veg', 'egg'],
    contains: ['milk', 'egg', 'meat', 'beef', 'pork', 'fish', 'shellfish'],
  },
  jain: {
    foodTypes: ['non_veg', 'egg'],
    contains: ['onion_garlic', 'root_vegetables', 'meat', 'beef', 'pork', 'fish', 'shellfish'],
  },
  halal: { foodTypes: [], contains: ['pork', 'alcohol'] },
  no_beef: { foodTypes: [], contains: ['beef'] },
  no_pork: { foodTypes: [], contains: ['pork'] },
  egg_free: { foodTypes: ['egg'], contains: ['egg'] },
};

/**
 * Every way an item clashes with a person's allergies and diets. Empty means fine.
 * Items that are not food (a pen, a notebook) never clash.
 */
export function dietConflicts(item: CanteenItemFacts, person: DietProfile): DietConflict[] {
  if (item.foodType === 'not_food') return [];
  const out: DietConflict[] = [];
  for (const a of person.allergies) {
    if (item.contains.includes(a)) out.push({ kind: 'allergy', code: a, because: a });
  }
  for (const d of person.diets) {
    const rule = DIET_RULES[d as CanteenDiet];
    if (!rule) continue;
    if (rule.foodTypes.includes(item.foodType)) {
      out.push({ kind: 'diet', code: d, because: item.foodType });
      continue;
    }
    const hit = item.contains.find((c) => rule.contains.includes(c));
    if (hit) out.push({ kind: 'diet', code: d, because: hit });
  }
  return out;
}

export interface SaleLineInput {
  quantity: number;
  unitPriceMinor: bigint;
  /** Tax rate in basis points, inside the price (menu prices are what people pay). */
  taxRateBp: number;
}

export interface SaleLineTotal {
  amountMinor: bigint;
  taxMinor: bigint;
}

/** Rounds a / b to the nearest integer, halves away from zero (a, b >= 0). */
function divRound(a: bigint, b: bigint): bigint {
  return (a * 2n + b) / (b * 2n);
}

/** One line's amount and the tax inside it. */
export function saleLine(line: SaleLineInput): SaleLineTotal {
  if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 100) {
    throw new Error('quantity must be a whole number from 1 to 100');
  }
  if (line.unitPriceMinor < 0n) throw new Error('price cannot be negative');
  if (!Number.isInteger(line.taxRateBp) || line.taxRateBp < 0 || line.taxRateBp > 10000) {
    throw new Error('tax rate must be 0 to 10000 basis points');
  }
  const amountMinor = line.unitPriceMinor * BigInt(line.quantity);
  const bp = BigInt(line.taxRateBp);
  const taxMinor = bp === 0n ? 0n : divRound(amountMinor * bp, 10000n + bp);
  return { amountMinor, taxMinor };
}

export function saleTotals(lines: readonly SaleLineInput[]): {
  lines: SaleLineTotal[];
  totalMinor: bigint;
  taxMinor: bigint;
} {
  if (lines.length === 0) throw new Error('a sale needs at least one item');
  const out = lines.map(saleLine);
  return {
    lines: out,
    totalMinor: out.reduce((s, l) => s + l.amountMinor, 0n),
    taxMinor: out.reduce((s, l) => s + l.taxMinor, 0n),
  };
}

export interface WalletControls {
  dailyLimitMinor: bigint | null;
  blockedCategories: readonly string[];
  blockedItemIds: readonly string[];
}

export type ControlRefusal =
  | { kind: 'daily_limit'; limitMinor: bigint; spentMinor: bigint }
  | { kind: 'blocked_category'; category: string }
  | { kind: 'blocked_item'; itemId: string };

/** What a parent's wallet controls refuse in this sale, given what was spent today. */
export function controlRefusals(
  controls: WalletControls,
  items: readonly { itemId: string; category: string }[],
  spentTodayMinor: bigint,
  saleMinor: bigint,
): ControlRefusal[] {
  const out: ControlRefusal[] = [];
  for (const i of items) {
    if (controls.blockedItemIds.includes(i.itemId)) {
      out.push({ kind: 'blocked_item', itemId: i.itemId });
    } else if (controls.blockedCategories.includes(i.category)) {
      out.push({ kind: 'blocked_category', category: i.category });
    }
  }
  if (controls.dailyLimitMinor !== null && spentTodayMinor + saleMinor > controls.dailyLimitMinor) {
    out.push({
      kind: 'daily_limit',
      limitMinor: controls.dailyLimitMinor,
      spentMinor: spentTodayMinor,
    });
  }
  return out;
}

/** D15's default offline allowance per student per day: Rs 100 or $5, in minor units. */
export function defaultOfflineAllowanceMinor(currency: string): bigint {
  return currency.toUpperCase() === 'INR' ? 10000n : 500n;
}

/**
 * A sale made while the counter was offline was already handed over, so it is never
 * refused. It comes off the wallet while the balance stays within the allowance below
 * zero; past that it is recorded as unpaid, to settle at the office (D15).
 */
export function offlineOutcome(
  balanceMinor: bigint,
  totalMinor: bigint,
  allowanceMinor: bigint,
): 'wallet' | 'unpaid' {
  return balanceMinor - totalMinor >= -allowanceMinor ? 'wallet' : 'unpaid';
}

/** True once the balance is at or below the alert level, and the level is set. */
export function isLowBalance(balanceMinor: bigint, thresholdMinor: bigint): boolean {
  return thresholdMinor > 0n && balanceMinor <= thresholdMinor;
}

/** Pre-orders are open until the menu's cut-off, or until the menu is closed. */
export function preorderOpen(
  menu: { preorderCutoffAt: Date | null; closedAt: Date | null },
  now: Date,
): boolean {
  if (menu.closedAt) return false;
  if (!menu.preorderCutoffAt) return false;
  return now.getTime() < menu.preorderCutoffAt.getTime();
}
