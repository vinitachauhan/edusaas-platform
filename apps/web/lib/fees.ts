import {
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  MANUAL_METHODS,
  PAYMENT_METHODS,
  PAYOUT_PURPOSES,
  type PayoutPurpose,
} from '@edusaas/domain';
import { t } from '@edusaas/i18n';

export { EXPENSE_CATEGORIES, MANUAL_METHODS, PAYMENT_METHODS, PAYOUT_PURPOSES };

/** Minor units (a number from the fees API) as an amount: ₹3,500.00, $150.00. */
export function amount(minor: number | null | undefined, currency: string): string {
  if (minor === null || minor === undefined) return '—';
  return new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    style: 'currency',
    currency,
  }).format(minor / 100);
}

/** A typed major amount ("3500" or "3,500.50") in minor units; null if not a valid amount. */
export function toMinor(text: string): number | null {
  const s = text.replace(/,/g, '').trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const v = Math.round(Number(s) * 100);
  return v > 0 ? v : null;
}

/** A client key per submitted form, so a double click or retry records nothing twice. */
export const newKey = (prefix: string) =>
  `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

export type Method = (typeof PAYMENT_METHODS)[number];
export const methodLabel = (m: string) => t(`fees.method.${m as Method}`);

export const INVOICE_STATUSES = ['open', 'partly_paid', 'paid', 'cancelled'] as const;
export const invoiceStatusLabel = (s: string) =>
  t(`fees.invoiceStatus.${s as (typeof INVOICE_STATUSES)[number]}`);

export const modeLabel = (m: string) =>
  t(m === 'platform' ? 'fees.mode.platform' : 'fees.mode.bypass');

export const expenseLabel = (c: string) => t(`finance.category.${c as ExpenseCategory}`);

export const purposeLabel = (p: string) => t(`finance.purpose.${p as PayoutPurpose}`);

export interface Invoice {
  id: string;
  title: string;
  dueOn: string;
  currency: string;
  grossMinor: number;
  concessionMinor: number;
  fineMinor: number;
  paidMinor: number;
  outstandingMinor: number;
  status: string;
  overdue: boolean;
  cancelReason: string | null;
}

export interface Payment {
  id: string;
  receiptNo: string;
  paidOn: string;
  amountMinor: number;
  method: string;
  mode: string;
  source: string;
  reference: string | null;
  status: string;
  refundedMinor: number;
  advanceMinor: number;
  online: boolean;
  refunds: {
    id: string;
    amountMinor: number;
    status: string;
    method: string;
    reason: string | null;
    createdAt: string;
  }[];
}

export interface StudentFees {
  student: {
    id: string;
    name: string;
    admissionNo: string | null;
    groupName: string;
    status: string;
  };
  currency: string;
  today: string;
  totals: { outstandingMinor: number; overdueMinor: number; advanceMinor: number };
  invoices: Invoice[];
  payments: Payment[];
  can: {
    collect?: boolean;
    refund?: boolean;
    manage?: boolean;
    concession?: boolean;
    pay?: boolean;
  };
}
