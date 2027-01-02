import { t } from '@edusaas/i18n';
import {
  CANTEEN_ALLERGIES,
  CANTEEN_CONTAINS,
  CANTEEN_DIETS,
  CANTEEN_FOOD_TYPES,
  CANTEEN_SLOTS,
  CANTEEN_TOPUP_METHODS,
} from '@edusaas/domain';

/** Canteen labels and shapes shared by the canteen screens (ADR 0016). */
export const containsLabel = (c: string) => t(`ca.c.${c}` as 'ca.c.peanut');
export const dietLabel = (d: string) => t(`ca.d.${d}` as 'ca.d.veg');
export const foodTypeLabel = (f: string) => t(`ca.f.${f}` as 'ca.f.veg');
export const slotLabel = (s: string) => t(`ca.s.${s}` as 'ca.s.lunch');
export const methodLabel = (m: string) => t(`ca.m.${m}` as 'ca.m.cash');
export const payLabel = (m: string) => t(`ca.p.${m}` as 'ca.p.wallet');
export const saleStatusLabel = (s: string) => t(`ca.st.${s}` as 'ca.st.completed');
export const entryLabel = (k: string) => t(`ca.e.${k}` as 'ca.e.topup');

export const allergyOptions = CANTEEN_ALLERGIES.map((v) => ({ value: v, label: containsLabel(v) }));
export const containsOptions = CANTEEN_CONTAINS.map((v) => ({ value: v, label: containsLabel(v) }));
export const dietOptions = CANTEEN_DIETS.map((v) => ({ value: v, label: dietLabel(v) }));
export const foodTypeOptions = CANTEEN_FOOD_TYPES.map((v) => ({
  value: v,
  label: foodTypeLabel(v),
}));
export const slotOptions = CANTEEN_SLOTS.map((v) => ({ value: v, label: slotLabel(v) }));
export const methodOptions = CANTEEN_TOPUP_METHODS.map((v) => ({
  value: v,
  label: methodLabel(v),
}));

export interface CanteenItem {
  id: string;
  branchId: string;
  name: string;
  category: string;
  priceMinor: number;
  foodType: string;
  contains: string[];
  taxRateBp: number;
  inventoryItemId: string | null;
  onHand: number | null;
  available: boolean;
  archived: boolean;
}

export interface CanteenMenu {
  id: string;
  branchId: string;
  date: string;
  slot: string;
  preorderCutoffAt: string | null;
  preorderOpen: boolean;
  closedAt: string | null;
  note: string | null;
  items: (CanteenItem & { maxPreorders: number | null; ordered: number })[];
}

export interface Wallet {
  id: string;
  branchId: string;
  currency: string;
  balanceMinor: number;
  dailyLimitMinor: number | null;
  blockedCategories: string[];
  blockedItemIds: string[];
  hasCard: boolean;
}

export interface Sale {
  id: string;
  counter: string;
  studentId: string | null;
  staffId: string | null;
  holder: string | null;
  payMethod: string;
  status: string;
  totalMinor: number;
  taxMinor: number;
  currency: string;
  saleDate: string;
  soldAt: string;
  offline: boolean;
  overridden: string[];
}

export interface DietClash {
  kind: 'allergy' | 'diet';
  code: string;
  because: string;
  item: string;
}

/** "Peanut allergy: Peanut chikki" / "Veg diet: Omelette (egg)". */
export const clashText = (c: DietClash) =>
  c.kind === 'allergy'
    ? t('ca.clashAllergy', { what: containsLabel(c.code), item: c.item })
    : t('ca.clashDiet', {
        diet: dietLabel(c.code),
        item: c.item,
        because:
          c.because in { veg: 1, egg: 1, non_veg: 1 }
            ? foodTypeLabel(c.because)
            : containsLabel(c.because),
      });

/** A fresh key for each sale or top-up, so a retried request is recorded once. */
export const newKey = () =>
  `w-${typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`}`;

/** Rupees or dollars typed by a person, to minor units; null when not a number. */
export function toMinor(v: string): number | null {
  const x = Number(v.replace(/,/g, '').trim());
  return Number.isFinite(x) && x >= 0 ? Math.round(x * 100) : null;
}
