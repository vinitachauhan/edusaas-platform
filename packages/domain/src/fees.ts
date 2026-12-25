/**
 * Fee rules (ADR 0010 §1–4). Pure functions over integer minor units: the API loads
 * invoices, asks these functions what to levy and how to allocate, and posts the
 * result to the ledger. Amounts here are JS numbers holding safe integers (the
 * database's bigint columns are read with Number(); a single school's amounts are far
 * below 2^53).
 */

export const PAYMENT_METHODS = [
  'cash',
  'cheque',
  'bank_transfer',
  'upi',
  'card',
  'online',
] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

/** Methods an Accountant may enter by hand; `online` only comes from a gateway. */
export const MANUAL_METHODS = ['cash', 'cheque', 'bank_transfer', 'upi', 'card'] as const;

export const COLLECTION_MODES = ['bypass', 'platform'] as const;
export type CollectionMode = (typeof COLLECTION_MODES)[number];

export const INVOICE_STATUSES = ['open', 'partly_paid', 'paid', 'cancelled'] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export const EXPENSE_CATEGORIES = [
  'salaries',
  'rent',
  'utilities',
  'supplies',
  'maintenance',
  'transport',
  'events',
  'marketing',
  'taxes',
  'other',
] as const;
export type ExpenseCategory = (typeof EXPENSE_CATEGORIES)[number];

export const PAYOUT_PURPOSES = ['salary', 'vendor', 'refund', 'other'] as const;
export type PayoutPurpose = (typeof PAYOUT_PURPOSES)[number];

const assertMinor = (n: number, what: string) => {
  if (!Number.isSafeInteger(n))
    throw new RangeError(`${what} must be a whole number of minor units`);
};

// ---------------------------------------------------------------- dates

/** Whole days from `from` to `to` (YYYY-MM-DD, calendar days; negative if `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const a = Date.UTC(+from.slice(0, 4), +from.slice(5, 7) - 1, +from.slice(8, 10));
  const b = Date.UTC(+to.slice(0, 4), +to.slice(5, 7) - 1, +to.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}

export function addDays(date: string, days: number): string {
  const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)));
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * The financial year a date falls in, as a label: "2026-27" when the year starts in
 * April (India), "2026" when it starts in January.
 */
export function financialYear(date: string, startMonth = 4): string {
  if (!Number.isInteger(startMonth) || startMonth < 1 || startMonth > 12)
    throw new RangeError('startMonth must be 1-12');
  const y = +date.slice(0, 4);
  const m = +date.slice(5, 7);
  const start = m >= startMonth ? y : y - 1;
  return startMonth === 1
    ? String(start)
    : `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/** "RCT/2026-27/000123". The prefix is the organisation's (letters, digits, - and _). */
export function receiptNumber(prefix: string, fy: string, n: number): string {
  if (!Number.isInteger(n) || n < 1) throw new RangeError('Receipt numbers start at 1');
  return `${prefix}/${fy}/${String(n).padStart(6, '0')}`;
}

// ---------------------------------------------------------------- fines

export interface FineRule {
  kind: 'flat' | 'per_day';
  /** Flat amount, or the amount per day late. */
  amountMinor: number;
  /** Days after the due date before any fine. */
  graceDays: number;
  /** Most one invoice can be fined in total; null for no cap. */
  capMinor: number | null;
}

/**
 * The total fine an invoice has earned by `onDate`. Nothing while the principal is
 * fully paid or within the grace period. A per-day fine counts days after the grace
 * period ends.
 */
export function fineDue(
  rule: FineRule | null,
  dueOn: string,
  onDate: string,
  principalOutstanding: number,
): number {
  if (!rule || principalOutstanding <= 0) return 0;
  assertMinor(rule.amountMinor, 'Fine');
  const late = daysBetween(dueOn, onDate) - rule.graceDays;
  if (late <= 0) return 0;
  const raw = rule.kind === 'flat' ? rule.amountMinor : rule.amountMinor * late;
  return rule.capMinor === null ? raw : Math.min(raw, rule.capMinor);
}

// ---------------------------------------------------------------- concessions

export interface ConcessionRule {
  id: string;
  kind: 'percent' | 'fixed';
  /** Percent (0–100, up to 2 decimals) or minor units per invoice. */
  value: number;
  /** Fee heads it applies to; empty for all heads. */
  headIds: readonly string[];
}

export interface InvoiceLineInput {
  headId: string;
  grossMinor: number;
}

export interface LineConcession {
  headId: string;
  grossMinor: number;
  concessionMinor: number;
  /** Which concessions contributed, in minor units. */
  parts: { concessionId: string; amountMinor: number }[];
}

/**
 * Concessions for one invoice: percentages first (each on the gross, rounded down so a
 * concession never exceeds its rate), then fixed amounts spread over the lines they
 * cover in order. No line goes below zero.
 */
export function applyConcessions(
  lines: readonly InvoiceLineInput[],
  rules: readonly ConcessionRule[],
): LineConcession[] {
  const out: LineConcession[] = lines.map((l) => {
    assertMinor(l.grossMinor, 'Line amount');
    return { headId: l.headId, grossMinor: l.grossMinor, concessionMinor: 0, parts: [] };
  });
  const covers = (r: ConcessionRule, headId: string) =>
    r.headIds.length === 0 || r.headIds.includes(headId);
  const give = (line: LineConcession, id: string, amount: number) => {
    const n = Math.min(amount, line.grossMinor - line.concessionMinor);
    if (n <= 0) return 0;
    line.concessionMinor += n;
    const p = line.parts.find((x) => x.concessionId === id);
    if (p) p.amountMinor += n;
    else line.parts.push({ concessionId: id, amountMinor: n });
    return n;
  };
  for (const r of rules.filter((x) => x.kind === 'percent')) {
    if (r.value < 0 || r.value > 100) throw new RangeError('A percentage must be 0-100');
    for (const line of out)
      if (covers(r, line.headId))
        give(line, r.id, Math.floor((line.grossMinor * Math.round(r.value * 100)) / 10_000));
  }
  for (const r of rules.filter((x) => x.kind === 'fixed')) {
    assertMinor(r.value, 'Concession');
    let left = r.value;
    for (const line of out) if (left > 0 && covers(r, line.headId)) left -= give(line, r.id, left);
  }
  return out;
}

// ---------------------------------------------------------------- allocation

export interface OpenInvoice {
  id: string;
  dueOn: string;
  /** Principal still owed (net of concessions and earlier payments). */
  principalOutstanding: number;
  /** Fine levied and not yet paid or waived. */
  fineOutstanding: number;
}

export interface Allocation {
  invoiceId: string;
  fineMinor: number;
  principalMinor: number;
}

/**
 * Spreads a payment over invoices: oldest due date first (ties by id, so the result is
 * stable), the fine before the fee within each invoice. Whatever is left is an advance.
 */
export function allocatePayment(
  invoices: readonly OpenInvoice[],
  amountMinor: number,
): { allocations: Allocation[]; advanceMinor: number } {
  assertMinor(amountMinor, 'Payment');
  if (amountMinor <= 0) throw new RangeError('A payment must be more than zero');
  const ordered = [...invoices].sort((a, b) =>
    a.dueOn === b.dueOn ? a.id.localeCompare(b.id) : a.dueOn.localeCompare(b.dueOn),
  );
  let left = amountMinor;
  const allocations: Allocation[] = [];
  for (const inv of ordered) {
    if (left <= 0) break;
    const fine = Math.min(left, Math.max(0, inv.fineOutstanding));
    left -= fine;
    const principal = Math.min(left, Math.max(0, inv.principalOutstanding));
    left -= principal;
    if (fine + principal > 0)
      allocations.push({ invoiceId: inv.id, fineMinor: fine, principalMinor: principal });
  }
  return { allocations, advanceMinor: left };
}

/**
 * Takes an amount back off allocations, newest first and the fee before the fine
 * (the reverse of `allocatePayment`), for refunds. Returns what to subtract per
 * invoice and any part of the refund that came from the advance.
 */
export function reverseAllocations(
  allocations: readonly (Allocation & { order: number })[],
  amountMinor: number,
): { reversed: Allocation[]; fromAdvanceMinor: number } {
  assertMinor(amountMinor, 'Refund');
  let left = amountMinor;
  const reversed: Allocation[] = [];
  for (const a of [...allocations].sort((x, y) => y.order - x.order)) {
    if (left <= 0) break;
    const principal = Math.min(left, a.principalMinor);
    left -= principal;
    const fine = Math.min(left, a.fineMinor);
    left -= fine;
    if (principal + fine > 0)
      reversed.push({ invoiceId: a.invoiceId, fineMinor: fine, principalMinor: principal });
  }
  return { reversed, fromAdvanceMinor: left };
}

export function invoiceStatus(i: {
  cancelled: boolean;
  netMinor: number;
  fineMinor: number;
  paidMinor: number;
}): InvoiceStatus {
  if (i.cancelled) return 'cancelled';
  if (i.paidMinor >= i.netMinor + i.fineMinor) return 'paid';
  return i.paidMinor > 0 ? 'partly_paid' : 'open';
}

// ---------------------------------------------------------------- ledger

export interface Posting {
  accountKey: string;
  /** Debit positive, credit negative. */
  amountMinor: number;
}

/** Throws unless the postings balance (the database checks again on commit). */
export function assertBalanced(postings: readonly Posting[]): void {
  if (postings.length < 2) throw new RangeError('A ledger entry needs at least two postings');
  let sum = 0;
  for (const p of postings) {
    assertMinor(p.amountMinor, 'Posting');
    if (p.amountMinor === 0) throw new RangeError('A posting cannot be zero');
    sum += p.amountMinor;
  }
  if (sum !== 0) throw new RangeError(`Ledger entry does not balance (off by ${sum})`);
}

/** Merges postings to the same account and drops zero lines (keeps entries tidy). */
export function netPostings(postings: readonly Posting[]): Posting[] {
  const by = new Map<string, number>();
  for (const p of postings) by.set(p.accountKey, (by.get(p.accountKey) ?? 0) + p.amountMinor);
  return [...by.entries()]
    .filter(([, v]) => v !== 0)
    .map(([accountKey, amountMinor]) => ({ accountKey, amountMinor }));
}

/** Reminder stages for an invoice on a date, from the configured day offsets. */
export function reminderStage(
  dueOn: string,
  onDate: string,
  offsets: readonly number[],
): number | null {
  const d = daysBetween(dueOn, onDate);
  return offsets.includes(d) ? d : null;
}
