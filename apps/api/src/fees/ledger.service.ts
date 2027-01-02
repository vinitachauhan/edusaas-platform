import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { assertBalanced, netPostings } from '@edusaas/domain';
import type { FeeCollectionMode, LedgerAccountType } from '@edusaas/db';
import { AppError } from '../common/errors';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** A ledger account by its stable key; created on first use with this name and type. */
export interface AccountRef {
  key: string;
  name: string;
  type: LedgerAccountType;
}

const PAYOUT_NAMES: Record<string, string> = {
  salary: 'Payouts: salaries',
  vendor: 'Payouts: vendors',
  refund: 'Payouts: refunds',
  other: 'Payouts: other',
};

/** The standard chart of accounts (ADR 0010 §5). */
export const ACCOUNTS = {
  cash: { key: 'cash', name: 'Cash in hand', type: 'asset' },
  bank: { key: 'bank', name: 'Bank', type: 'asset' },
  receivable: { key: 'receivable', name: 'Fees receivable', type: 'asset' },
  platformBalance: { key: 'platform_balance', name: 'Platform balance', type: 'asset' },
  advances: { key: 'advances', name: 'Student advances', type: 'liability' },
  fineIncome: { key: 'fine_income', name: 'Late-fine income', type: 'income' },
  concessions: { key: 'concessions', name: 'Concessions', type: 'income' },
  scholarships: { key: 'scholarships', name: 'Scholarships', type: 'income' },
  gatewayCharges: { key: 'gateway_charges', name: 'Gateway charges', type: 'expense' },
  platformFees: { key: 'platform_fees', name: 'Platform fees', type: 'expense' },
  clearing: (accountId: string, label: string): AccountRef => ({
    key: `gateway_clearing:${accountId}`,
    name: `Gateway clearing: ${label}`.slice(0, 160),
    type: 'asset',
  }),
  feeIncome: (headId: string, name: string): AccountRef => ({
    key: `fee_income:${headId}`,
    name: `Fee income: ${name}`.slice(0, 160),
    type: 'income',
  }),
  expense: (category: string): AccountRef => ({
    key: `expense:${category}`,
    name: `Expenses: ${category.replace(/_/g, ' ')}`,
    type: 'expense',
  }),
  // Payroll (ADR 0013 §4): the run's approval accrues, its payouts settle the net.
  salaryExpense: { key: 'salary_expense', name: 'Salaries and wages', type: 'expense' },
  employerContributions: {
    key: 'payroll_employer',
    name: 'Employer payroll contributions',
    type: 'expense',
  },
  salaryPayable: { key: 'salary_payable', name: 'Net salaries payable', type: 'liability' },
  payrollDeductions: {
    key: 'payroll_deductions_payable',
    name: 'Payroll deductions payable',
    type: 'liability',
  },
  statutoryPayable: (code: string, label: string): AccountRef => ({
    key: `statutory_payable:${code}`,
    name: `Statutory payable: ${label}`.slice(0, 160),
    type: 'liability',
  }),
  // Inventory purchases (ADR 0014 section 6): consumables are expensed, assets capitalised.
  fixedAssets: { key: 'fixed_assets', name: 'Fixed assets', type: 'asset' },
  accountsPayable: { key: 'accounts_payable', name: 'Accounts payable', type: 'liability' },
  // Canteen (ADR 0016 section 3): wallet money is owed back until it is spent.
  canteenWallets: { key: 'canteen_wallets', name: 'Canteen wallets', type: 'liability' },
  canteenRevenue: { key: 'canteen_revenue', name: 'Canteen sales', type: 'income' },
  canteenTax: { key: 'canteen_tax_payable', name: 'Canteen tax payable', type: 'liability' },
  canteenReceivable: {
    key: 'canteen_receivable',
    name: 'Canteen sales receivable',
    type: 'asset',
  },
  payout: (purpose: string): AccountRef => ({
    key: `payout:${purpose}`,
    name: PAYOUT_NAMES[purpose] ?? `Payouts: ${purpose}`,
    type: 'expense',
  }),
} as const satisfies Record<string, AccountRef | ((...a: string[]) => AccountRef)>;

export interface EntryInput {
  tenantId: string;
  branchId?: string | null;
  kind: string;
  occurredOn: string;
  memo: string;
  sourceType?: string | null;
  sourceId?: string | null;
  mode?: FeeCollectionMode | null;
  /** Same key, same entry: a replayed command posts nothing new. */
  idempotencyKey: string;
  currency: string;
  userId?: string | null;
  reversesEntryId?: string | null;
  lines: { account: AccountRef; amountMinor: number }[];
}

/**
 * The tenant ledger (D10, ADR 0010 §5). Entries are append-only: the database refuses
 * updates and deletes from the application role, and refuses to commit an entry whose
 * postings do not balance. Postings to the platform balance also move the
 * `platform_balance` row, whose check constraint keeps it at zero or above.
 */
@Injectable()
export class LedgerService {
  async accountIds(trx: TenantTrx, tenantId: string, refs: readonly AccountRef[]) {
    const unique = [...new Map(refs.map((r) => [r.key, r])).values()];
    await trx
      .insertInto('app.ledger_account')
      .values(unique.map((r) => ({ tenant_id: tenantId, key: r.key, name: r.name, type: r.type })))
      .onConflict((oc) => oc.columns(['tenant_id', 'key']).doNothing())
      .execute();
    const rows = await trx
      .selectFrom('app.ledger_account')
      .select(['id', 'key'])
      .where(
        'key',
        'in',
        unique.map((r) => r.key),
      )
      .execute();
    return new Map(rows.map((r) => [r.key, r.id]));
  }

  /** Posts one entry, or returns the existing one for the same idempotency key. */
  async post(trx: TenantTrx, e: EntryInput): Promise<{ id: string; created: boolean }> {
    return (await this.postMany(trx, [e]))[0]!;
  }

  /** Posts many entries with a handful of statements (applying a fee structure). */
  async postMany(trx: TenantTrx, entries: readonly EntryInput[]) {
    if (!entries.length) return [];
    const prepared = entries.map((e) => {
      const net = netPostings(
        e.lines.map((l) => ({ accountKey: l.account.key, amountMinor: l.amountMinor })),
      );
      assertBalanced(net);
      return { e, net };
    });
    const tenantId = entries[0]!.tenantId;
    const ids = await this.accountIds(
      trx,
      tenantId,
      entries.flatMap((e) => e.lines.map((l) => l.account)),
    );
    const inserted = await trx
      .insertInto('app.ledger_entry')
      .values(
        prepared.map(({ e }) => ({
          tenant_id: e.tenantId,
          branch_id: e.branchId ?? null,
          kind: e.kind,
          occurred_on: e.occurredOn,
          memo: e.memo.slice(0, 300),
          source_type: e.sourceType ?? null,
          source_id: e.sourceId ?? null,
          mode: e.mode ?? null,
          idempotency_key: e.idempotencyKey,
          reverses_entry_id: e.reversesEntryId ?? null,
          created_by_user_id: e.userId ?? null,
        })),
      )
      .onConflict((oc) => oc.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returning(['id', 'idempotency_key'])
      .execute();
    const byKey = new Map(inserted.map((r) => [r.idempotency_key, r.id]));
    const fresh = prepared.filter(({ e }) => byKey.has(e.idempotencyKey));
    const postings = fresh.flatMap(({ e, net }) =>
      net.map((p) => ({
        tenant_id: e.tenantId,
        entry_id: byKey.get(e.idempotencyKey)!,
        account_id: ids.get(p.accountKey)!,
        amount_minor: p.amountMinor,
        currency: e.currency,
      })),
    );
    for (let i = 0; i < postings.length; i += 2000)
      await trx
        .insertInto('app.ledger_posting')
        .values(postings.slice(i, i + 2000))
        .execute();

    // Platform balance: one locked row per currency; the check constraint does the rest.
    const deltas = new Map<string, number>();
    for (const { e, net } of fresh)
      for (const p of net)
        if (p.accountKey === ACCOUNTS.platformBalance.key)
          deltas.set(e.currency, (deltas.get(e.currency) ?? 0) + p.amountMinor);
    for (const [currency, delta] of deltas)
      if (delta !== 0) await this.moveBalance(trx, tenantId, currency, delta);

    const existing = prepared.filter(({ e }) => !byKey.has(e.idempotencyKey));
    const old = existing.length
      ? await trx
          .selectFrom('app.ledger_entry')
          .select(['id', 'idempotency_key'])
          .where(
            'idempotency_key',
            'in',
            existing.map(({ e }) => e.idempotencyKey),
          )
          .execute()
      : [];
    const oldByKey = new Map(old.map((r) => [r.idempotency_key, r.id]));
    return entries.map((e) =>
      byKey.has(e.idempotencyKey)
        ? { id: byKey.get(e.idempotencyKey)!, created: true }
        : { id: oldByKey.get(e.idempotencyKey)!, created: false },
    );
  }

  private async moveBalance(trx: TenantTrx, tenantId: string, currency: string, delta: number) {
    // A zero row first, then a plain UPDATE: it takes the row lock (so racing payouts queue
    // here) and the check constraint sees the new balance. An upsert would test its
    // proposed row (the bare delta) against the constraint before finding the conflict.
    await trx
      .insertInto('app.platform_balance')
      .values({ tenant_id: tenantId, currency, balance_minor: 0, updated_at: new Date() })
      .onConflict((oc) => oc.columns(['tenant_id', 'currency']).doNothing())
      .execute();
    try {
      await trx
        .updateTable('app.platform_balance')
        .set({ balance_minor: sql`balance_minor + ${delta}::bigint`, updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('currency', '=', currency)
        .execute();
    } catch (err) {
      if ((err as { code?: string }).code === '23514')
        throw new AppError(
          409,
          'insufficient_balance',
          'The platform balance is too low for this payout. Make a deposit first.',
        );
      throw err;
    }
  }

  /** Posts the exact opposite of an entry (corrections are reversals, never edits). */
  async reverse(
    trx: TenantTrx,
    entryId: string,
    r: { memo: string; occurredOn: string; userId?: string | null; kind?: string },
  ) {
    const entry = await trx
      .selectFrom('app.ledger_entry')
      .selectAll()
      .where('id', '=', entryId)
      .executeTakeFirstOrThrow();
    const postings = await trx
      .selectFrom('app.ledger_posting as p')
      .innerJoin('app.ledger_account as a', 'a.id', 'p.account_id')
      .select(['a.key', 'a.name', 'a.type', 'p.amount_minor', 'p.currency'])
      .where('p.entry_id', '=', entryId)
      .execute();
    return this.post(trx, {
      tenantId: entry.tenant_id,
      branchId: entry.branch_id,
      kind: r.kind ?? `${entry.kind}_reversal`,
      occurredOn: r.occurredOn,
      memo: r.memo,
      sourceType: entry.source_type,
      sourceId: entry.source_id,
      mode: entry.mode,
      idempotencyKey: `reverse:${entryId}`,
      currency: postings[0]!.currency,
      userId: r.userId ?? null,
      reversesEntryId: entryId,
      lines: postings.map((p) => ({
        account: { key: p.key, name: p.name, type: p.type },
        amountMinor: -Number(p.amount_minor),
      })),
    });
  }

  async platformBalance(trx: TenantTrx, currency: string) {
    const r = await trx
      .selectFrom('app.platform_balance')
      .select('balance_minor')
      .where('currency', '=', currency)
      .executeTakeFirst();
    return r ? Number(r.balance_minor) : 0;
  }
}
