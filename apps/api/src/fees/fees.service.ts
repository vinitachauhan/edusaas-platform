import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  allocatePayment,
  applyConcessions,
  type ConcessionRule,
  financialYear,
  fineDue,
  type FineRule,
  invoiceStatus,
  localDate,
  minorDigits,
  receiptNumber,
  reverseAllocations,
} from '@edusaas/domain';
import type { AlertChannel, FeeCollectionMode, FeePaymentMethod } from '@edusaas/db';
import { decryptSecret } from '@edusaas/identity';
import { AuditService } from '../audit/audit.service';
import { AppError, badRequest, conflict, notFound } from '../common/errors';
import type { RequestContext } from '../common/request-context';
import { API_ENV, type ApiEnv } from '../env';
import { NotificationsService } from '../notifications/notifications.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import { FEE_GATEWAYS, type FeeGatewayRegistry, type GatewayCreds } from './gateways';
import { ACCOUNTS, type AccountRef, LedgerService } from './ledger.service';

export const P = {
  VIEW: 'fees.view',
  STRUCTURE: 'fees.structure.manage',
  COLLECT: 'fees.collect',
  CONCESSION: 'fees.concession.approve',
  REFUND: 'fees.refund',
  PAY: 'fees.pay',
  REPORTS: 'fees.reports.view',
  LEDGER: 'ledger.view',
  EXPENSES: 'expenses.manage',
  PAYOUT_CREATE: 'payouts.create',
  PAYOUT_APPROVE: 'payouts.approve',
  EXPORT: 'finance.export',
} as const;

/** Off until legal clears Q8 (ADR 0010 §6, §8). */
export const PLATFORM_FLAG = 'fees.platform_mode';

export type GatewayAccountRow = {
  id: string;
  tenant_id: string;
  branch_id: string | null;
  provider: 'razorpay' | 'stripe' | 'simulated';
  mode: 'own' | 'platform';
  label: string;
  key_id: string | null;
  secret_enc: string | null;
  webhook_secret_enc: string | null;
  connected_account_id: string | null;
  status: 'active' | 'disabled';
};

type InvoiceRow = {
  id: string;
  student_id: string;
  branch_id: string;
  structure_id: string | null;
  academic_year_id: string | null;
  title: string;
  due_on: string;
  currency: string;
  gross_minor: string;
  concession_minor: string;
  fine_minor: string;
  fine_waived_minor: string;
  paid_principal_minor: string;
  paid_fine_minor: string;
  status: string;
};

export const n = (v: string | number | null | undefined) =>
  v === null || v === undefined ? 0 : Number(v);

/** What is still owed on an invoice: the fee and the levied fine. */
export function owed(i: InvoiceRow) {
  return {
    principal: n(i.gross_minor) - n(i.concession_minor) - n(i.paid_principal_minor),
    fine: n(i.fine_minor) - n(i.fine_waived_minor) - n(i.paid_fine_minor),
  };
}

/** "INR 3,500.00": the ISO code, not a symbol, so SMS templates and PDF fonts carry it. */
export function formatMoney(minor: number, currency: string) {
  const d = minorDigits(currency);
  const amount = new Intl.NumberFormat(currency === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  }).format(minor / 10 ** d);
  return `${currency} ${amount}`;
}

export interface PaymentInput {
  tenantId: string;
  tenantName: string;
  studentId: string;
  amountMinor: number;
  currency: string;
  mode: FeeCollectionMode;
  method: FeePaymentMethod;
  source: 'manual' | 'webhook' | 'reconciliation';
  account?: GatewayAccountRow | null;
  gatewayRef?: string | null;
  checkoutId?: string | null;
  invoiceIds?: string[] | null;
  paidOn: string;
  reference?: string | null;
  note?: string | null;
  idempotencyKey: string;
  userId?: string | null;
  platformFeeMinor?: number;
}

/**
 * Fee money operations (ADR 0010 §1–5). Every operation runs in the caller's tenant
 * transaction and posts its ledger entry there, so an invoice, payment or refund exists
 * exactly when its ledger entry does.
 */
@Injectable()
export class FeesService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(FEE_GATEWAYS) private readonly gateways: FeeGatewayRegistry,
  ) {}

  // ---------------------------------------------------------------- settings, gateways

  async settings(trx: TenantTrx) {
    const s = await trx.selectFrom('app.fee_setting').selectAll().executeTakeFirst();
    return {
      receiptPrefix: s?.receipt_prefix ?? 'RCT',
      fyStartMonth: s?.fy_start_month ?? null,
      remindersEnabled: s?.reminders_enabled ?? true,
      reminderOffsets: s?.reminder_offsets ?? [-3, 0, 7],
      reminderChannels: (s?.reminder_channels ?? ['in_app', 'sms']) as AlertChannel[],
    };
  }

  /** India's financial year starts in April; elsewhere January, unless set. */
  fyStart(setting: number | null, country: string) {
    return setting ?? (country === 'IN' ? 4 : 1);
  }

  creds(a: GatewayAccountRow): GatewayCreds {
    const dec = (v: string | null) => (v ? decryptSecret(this.env.MFA_ENCRYPTION_KEY, v) : null);
    return {
      accountId: a.id,
      tenantId: a.tenant_id,
      provider: a.provider,
      mode: a.mode,
      keyId: a.key_id,
      secret: dec(a.secret_enc),
      webhookSecret: dec(a.webhook_secret_enc),
      connectedAccountId: a.connected_account_id,
    };
  }

  gateway(a: GatewayAccountRow) {
    return this.gateways.get(a.provider);
  }

  async account(trx: TenantTrx, id: string) {
    const a = await trx
      .selectFrom('app.gateway_account')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Gateway account');
    return a as GatewayAccountRow;
  }

  /** The ledger account money arrives in or leaves from, by mode and method. */
  moneyAccount(
    p: { mode: FeeCollectionMode; method: string },
    account?: GatewayAccountRow | null,
  ): AccountRef {
    if (p.mode === 'platform') return ACCOUNTS.platformBalance;
    if (account) return ACCOUNTS.clearing(account.id, account.label);
    return p.method === 'cash' ? ACCOUNTS.cash : ACCOUNTS.bank;
  }

  today(tz: string) {
    return localDate(new Date(), tz);
  }

  dayOf(at: Date, tz: string) {
    return localDate(at, tz);
  }

  /** Sends queued receipts and reminders after the transaction that queued them commits. */
  kick(tenantId: string) {
    this.notifications.kick(tenantId);
  }

  /** Queues guardian notifications in the caller's transaction; `kick` after commit. */
  notifyGuardians(
    trx: TenantTrx,
    tenantId: string,
    items: Parameters<NotificationsService['queueForGuardians']>[2],
  ) {
    return this.notifications.queueForGuardians(trx, tenantId, items);
  }

  // ---------------------------------------------------------------- fines

  async fineRules(trx: TenantTrx, structureIds: string[]) {
    const ids = [...new Set(structureIds)];
    const rows = ids.length
      ? await trx
          .selectFrom('app.fee_structure')
          .select(['id', 'fine_kind', 'fine_amount_minor', 'fine_grace_days', 'fine_cap_minor'])
          .where('id', 'in', ids)
          .execute()
      : [];
    return new Map<string, FineRule | null>(
      rows.map((r) => [
        r.id,
        r.fine_kind
          ? {
              kind: r.fine_kind,
              amountMinor: n(r.fine_amount_minor),
              graceDays: r.fine_grace_days,
              capMinor: r.fine_cap_minor === null ? null : n(r.fine_cap_minor),
            }
          : null,
      ]),
    );
  }

  /** Today's fine not yet levied, for display (dues lists). */
  pendingFine(i: InvoiceRow, rule: FineRule | null | undefined, onDate: string) {
    const total = fineDue(rule ?? null, i.due_on, onDate, owed(i).principal);
    return Math.max(0, total - n(i.fine_minor));
  }

  /** Makes earned fines permanent on these invoices (at payment time and nightly). */
  async levyFines(
    trx: TenantTrx,
    tenantId: string,
    invoices: InvoiceRow[],
    onDate: string,
    userId: string | null,
  ) {
    const open = invoices.filter(
      (i) => i.structure_id && (i.status === 'open' || i.status === 'partly_paid'),
    );
    if (!open.length) return 0;
    const rules = await this.fineRules(
      trx,
      open.map((i) => i.structure_id!),
    );
    let count = 0;
    for (const i of open) {
      const add = this.pendingFine(i, rules.get(i.structure_id!), onDate);
      if (add <= 0) continue;
      const total = n(i.fine_minor) + add;
      await trx
        .updateTable('app.fee_invoice')
        .set({ fine_minor: total, status: 'open', updated_at: new Date() })
        .where('id', '=', i.id)
        .execute();
      i.fine_minor = String(total);
      await this.fixStatus(trx, i.id);
      await this.ledger.post(trx, {
        tenantId,
        branchId: i.branch_id,
        kind: 'fine',
        occurredOn: onDate,
        memo: `Late fine: ${i.title}`,
        sourceType: 'fee_invoice',
        sourceId: i.id,
        idempotencyKey: `fine:${i.id}:${total}`,
        currency: i.currency,
        userId,
        lines: [
          { account: ACCOUNTS.receivable, amountMinor: add },
          { account: ACCOUNTS.fineIncome, amountMinor: -add },
        ],
      });
      count++;
    }
    return count;
  }

  async fixStatus(trx: TenantTrx, invoiceId: string) {
    const i = await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .executeTakeFirstOrThrow();
    const status = invoiceStatus({
      cancelled: !!i.cancelled_at,
      netMinor: n(i.gross_minor) - n(i.concession_minor),
      fineMinor: n(i.fine_minor) - n(i.fine_waived_minor),
      paidMinor: n(i.paid_principal_minor) + n(i.paid_fine_minor),
    });
    if (status !== i.status)
      await trx
        .updateTable('app.fee_invoice')
        .set({ status, updated_at: new Date() })
        .where('id', '=', i.id)
        .execute();
    return status;
  }

  async openInvoices(trx: TenantTrx, studentId: string, ids?: string[] | null) {
    let q = trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('student_id', '=', studentId)
      .where('status', 'in', ['open', 'partly_paid']);
    if (ids?.length) q = q.where('id', 'in', ids);
    return (await q.orderBy('due_on').orderBy('id').execute()) as InvoiceRow[];
  }

  // ---------------------------------------------------------------- concessions

  async concessionRules(trx: TenantTrx, studentId: string, yearId: string) {
    const rows = await trx
      .selectFrom('app.student_concession as sc')
      .innerJoin('app.concession_type as t', 't.id', 'sc.type_id')
      .select(['t.id', 't.kind', 't.value', 't.head_ids', 't.is_scholarship'])
      .where('sc.student_id', '=', studentId)
      .where('sc.academic_year_id', '=', yearId)
      .where('sc.status', '=', 'approved')
      .execute();
    return {
      rules: rows.map((r): ConcessionRule => ({
        id: r.id,
        kind: r.kind,
        value: r.kind === 'percent' ? Number(r.value) : Math.round(Number(r.value)),
        headIds: r.head_ids,
      })),
      scholarship: new Map(rows.map((r) => [r.id, r.is_scholarship])),
    };
  }

  async concessionAccountsFor(trx: TenantTrx, typeIds: string[]) {
    const rows = typeIds.length
      ? await trx
          .selectFrom('app.concession_type')
          .select(['id', 'is_scholarship'])
          .where('id', 'in', typeIds)
          .execute()
      : [];
    const by = new Map(rows.map((r) => [r.id, r.is_scholarship]));
    return (id: string) => (by.get(id) ? ACCOUNTS.scholarships : ACCOUNTS.concessions);
  }

  /**
   * Re-applies a student's approved concessions to their unpaid structure invoices for a
   * year (after an approval or a revocation). Invoices with payments keep their
   * concessions unless the new net still covers what was paid.
   */
  async recomputeConcessions(
    trx: TenantTrx,
    tenantId: string,
    studentId: string,
    yearId: string,
    userId: string | null,
    today: string,
    /** The concession status change that caused this ("sc:<id>:approved"); happens once. */
    changeKey: string,
  ) {
    const { rules } = await this.concessionRules(trx, studentId, yearId);
    const invoices = (await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('student_id', '=', studentId)
      .where('academic_year_id', '=', yearId)
      .where('structure_id', 'is not', null)
      .where('status', 'in', ['open', 'partly_paid'])
      .execute()) as InvoiceRow[];
    let changed = 0;
    for (const inv of invoices) {
      const lines = await trx
        .selectFrom('app.fee_invoice_line')
        .selectAll()
        .where('invoice_id', '=', inv.id)
        .execute();
      const next = applyConcessions(
        lines.map((l) => ({ headId: l.head_id, grossMinor: n(l.gross_minor) })),
        rules,
      );
      const newTotal = next.reduce((s, l) => s + l.concessionMinor, 0);
      const oldTotal = n(inv.concession_minor);
      if (
        newTotal === oldTotal &&
        lines.every((l, i) => n(l.concession_minor) === next[i]!.concessionMinor)
      )
        continue;
      if (n(inv.gross_minor) - newTotal < n(inv.paid_principal_minor)) continue;
      // Ledger: the change per concession type against the receivable.
      const deltas = new Map<string, number>();
      for (const l of lines)
        for (const p of l.concession_parts)
          deltas.set(p.concessionId, (deltas.get(p.concessionId) ?? 0) - p.amountMinor);
      for (const l of next)
        for (const p of l.parts)
          deltas.set(p.concessionId, (deltas.get(p.concessionId) ?? 0) + p.amountMinor);
      const accountOf = await this.concessionAccountsFor(trx, [...deltas.keys()]);
      for (const l of next)
        await trx
          .updateTable('app.fee_invoice_line')
          .set({ concession_minor: l.concessionMinor, concession_parts: JSON.stringify(l.parts) })
          .where('invoice_id', '=', inv.id)
          .where('head_id', '=', l.headId)
          .execute();
      await trx
        .updateTable('app.fee_invoice')
        .set({ concession_minor: newTotal, updated_at: new Date() })
        .where('id', '=', inv.id)
        .execute();
      await this.fixStatus(trx, inv.id);
      const lineItems = [...deltas.entries()]
        .filter(([, v]) => v !== 0)
        .map(([id, v]) => ({ account: accountOf(id), amountMinor: v }));
      if (lineItems.length)
        await this.ledger.post(trx, {
          tenantId,
          branchId: inv.branch_id,
          kind: 'concession',
          occurredOn: today,
          memo: `Concession change: ${inv.title}`,
          sourceType: 'fee_invoice',
          sourceId: inv.id,
          idempotencyKey: `concession:${inv.id}:${changeKey}`,
          currency: inv.currency,
          userId,
          lines: [...lineItems, { account: ACCOUNTS.receivable, amountMinor: oldTotal - newTotal }],
        });
      changed++;
    }
    return changed;
  }

  // ---------------------------------------------------------------- applying a structure

  /** Creates the missing invoices of a structure for every active student it covers. */
  async applyStructure(
    trx: TenantTrx,
    t: { tenantId: string; currency: string; userId: string | null; today: string },
    structureId: string,
    studentIds: string[],
  ) {
    const s = await trx
      .selectFrom('app.fee_structure')
      .selectAll()
      .where('id', '=', structureId)
      .executeTakeFirstOrThrow();
    const instalments = await trx
      .selectFrom('app.fee_instalment')
      .selectAll()
      .where('structure_id', '=', s.id)
      .orderBy('position')
      .orderBy('due_on')
      .execute();
    const lines = await trx
      .selectFrom('app.fee_structure_line as l')
      .innerJoin('app.fee_head as h', 'h.id', 'l.head_id')
      .select(['l.instalment_id', 'l.head_id', 'l.amount_minor', 'h.name as head_name'])
      .where('l.structure_id', '=', s.id)
      .execute();
    if (!instalments.length || !lines.length)
      throw badRequest('structure_empty', 'Add instalments and amounts first');
    const existing = new Set(
      (
        await trx
          .selectFrom('app.fee_invoice')
          .select(['student_id', 'instalment_id'])
          .where('structure_id', '=', s.id)
          .execute()
      ).map((r) => `${r.student_id}:${r.instalment_id}`),
    );
    const heads = new Map(lines.map((l) => [l.head_id, l.head_name]));
    let created = 0;
    for (let i = 0; i < studentIds.length; i += 250) {
      const batch = studentIds.slice(i, i + 250);
      const rulesBy = new Map<string, Awaited<ReturnType<FeesService['concessionRules']>>>();
      for (const st of batch)
        rulesBy.set(st, await this.concessionRules(trx, st, s.academic_year_id));
      const scholarshipIds = new Set<string>();
      const invoices: {
        row: Record<string, unknown>;
        lines: ReturnType<typeof applyConcessions>;
        studentId: string;
        title: string;
      }[] = [];
      for (const st of batch)
        for (const inst of instalments) {
          if (existing.has(`${st}:${inst.id}`)) continue;
          const instLines = lines.filter((l) => l.instalment_id === inst.id);
          if (!instLines.length) continue;
          const r = rulesBy.get(st)!;
          for (const [id, sch] of r.scholarship) if (sch) scholarshipIds.add(id);
          const applied = applyConcessions(
            instLines.map((l) => ({ headId: l.head_id, grossMinor: n(l.amount_minor) })),
            r.rules,
          );
          const gross = applied.reduce((a, l) => a + l.grossMinor, 0);
          const conc = applied.reduce((a, l) => a + l.concessionMinor, 0);
          const title = `${s.name}: ${inst.name}`.slice(0, 200);
          invoices.push({
            studentId: st,
            title,
            lines: applied,
            row: {
              tenant_id: t.tenantId,
              branch_id: s.branch_id,
              student_id: st,
              academic_year_id: s.academic_year_id,
              structure_id: s.id,
              instalment_id: inst.id,
              title,
              due_on: inst.due_on,
              currency: t.currency,
              gross_minor: gross,
              concession_minor: conc,
              status: gross - conc === 0 ? 'paid' : 'open',
              updated_at: new Date(),
            },
          });
        }
      if (!invoices.length) continue;
      const ids = await trx
        .insertInto('app.fee_invoice')
        .values(invoices.map((x) => x.row as never))
        .returning('id')
        .execute();
      await trx
        .insertInto('app.fee_invoice_line')
        .values(
          invoices.flatMap((x, k) =>
            x.lines.map((l) => ({
              tenant_id: t.tenantId,
              invoice_id: ids[k]!.id,
              head_id: l.headId,
              gross_minor: l.grossMinor,
              concession_minor: l.concessionMinor,
              concession_parts: JSON.stringify(l.parts),
            })),
          ),
        )
        .execute();
      await this.ledger.postMany(
        trx,
        invoices.map((x, k) => {
          const gross = x.lines.reduce((a, l) => a + l.grossMinor, 0);
          const conc = x.lines.reduce((a, l) => a + l.concessionMinor, 0);
          return {
            tenantId: t.tenantId,
            branchId: s.branch_id,
            kind: 'invoice',
            occurredOn: t.today,
            memo: x.title,
            sourceType: 'fee_invoice',
            sourceId: ids[k]!.id,
            idempotencyKey: `invoice:${ids[k]!.id}`,
            currency: t.currency,
            userId: t.userId,
            lines: [
              { account: ACCOUNTS.receivable, amountMinor: gross - conc },
              ...x.lines.map((l) => ({
                account: ACCOUNTS.feeIncome(l.headId, heads.get(l.headId) ?? 'Fee'),
                amountMinor: -l.grossMinor,
              })),
              ...x.lines.flatMap((l) =>
                l.parts.map((p) => ({
                  account: scholarshipIds.has(p.concessionId)
                    ? ACCOUNTS.scholarships
                    : ACCOUNTS.concessions,
                  amountMinor: p.amountMinor,
                })),
              ),
            ],
          };
        }),
      );
      created += invoices.length;
    }
    await trx
      .updateTable('app.fee_structure')
      .set({ status: 'published', applied_at: new Date(), updated_at: new Date() })
      .where('id', '=', s.id)
      .execute();
    return created;
  }

  /** A one-off charge (a cheque-bounce charge, a lost ID card). */
  async addInvoice(
    trx: TenantTrx,
    t: { tenantId: string; currency: string; userId: string | null; today: string },
    i: {
      studentId: string;
      branchId: string;
      headId: string;
      headName: string;
      title: string;
      amountMinor: number;
      dueOn: string;
    },
  ) {
    const inv = await trx
      .insertInto('app.fee_invoice')
      .values({
        tenant_id: t.tenantId,
        branch_id: i.branchId,
        student_id: i.studentId,
        title: i.title,
        due_on: i.dueOn,
        currency: t.currency,
        gross_minor: i.amountMinor,
        updated_at: new Date(),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await trx
      .insertInto('app.fee_invoice_line')
      .values({
        tenant_id: t.tenantId,
        invoice_id: inv.id,
        head_id: i.headId,
        gross_minor: i.amountMinor,
      })
      .execute();
    await this.ledger.post(trx, {
      tenantId: t.tenantId,
      branchId: i.branchId,
      kind: 'invoice',
      occurredOn: t.today,
      memo: i.title,
      sourceType: 'fee_invoice',
      sourceId: inv.id,
      idempotencyKey: `invoice:${inv.id}`,
      currency: t.currency,
      userId: t.userId,
      lines: [
        { account: ACCOUNTS.receivable, amountMinor: i.amountMinor },
        { account: ACCOUNTS.feeIncome(i.headId, i.headName), amountMinor: -i.amountMinor },
      ],
    });
    return inv.id;
  }

  /**
   * A charge raised by another module (transport, hostel, a library fine) under its own
   * fee head, created on first use (ADR 0014 sections 3 to 5). It is an ordinary invoice:
   * parents pay it in the fee module and it posts to the ledger like any other.
   */
  async addModuleCharge(
    trx: TenantTrx,
    ctx: RequestContext,
    headName: string,
    i: { studentId: string; branchId: string; title: string; amountMinor: number; dueOn: string },
  ) {
    const t = ctx.tenant!;
    const head = await trx
      .insertInto('app.fee_head')
      .values({ tenant_id: t.tenantId, name: headName })
      .onConflict((oc) => oc.columns(['tenant_id', 'name']).doUpdateSet({ archived_at: null }))
      .returning(['id', 'name'])
      .executeTakeFirstOrThrow();
    return this.addInvoice(
      trx,
      {
        tenantId: t.tenantId,
        currency: t.currency,
        userId: ctx.session?.device ? null : (ctx.session?.userId ?? null),
        today: this.today(t.timezone),
      },
      { ...i, headId: head.id, headName: head.name },
    );
  }

  /** Cancels an invoice with nothing paid: its whole position comes off the books. */
  async cancelInvoice(
    trx: TenantTrx,
    tenantId: string,
    invoiceId: string,
    reason: string,
    userId: string | null,
    today: string,
  ) {
    const inv = (await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .forUpdate()
      .executeTakeFirst()) as (InvoiceRow & { cancelled_at: Date | null }) | undefined;
    if (!inv) throw notFound('Invoice');
    if (inv.cancelled_at) throw conflict('already_cancelled', 'This invoice is already cancelled');
    if (n(inv.paid_principal_minor) + n(inv.paid_fine_minor) > 0)
      throw conflict('invoice_paid', 'Refund the payments on this invoice before cancelling it');
    const lines = await trx
      .selectFrom('app.fee_invoice_line as l')
      .innerJoin('app.fee_head as h', 'h.id', 'l.head_id')
      .select(['l.head_id', 'h.name', 'l.gross_minor', 'l.concession_parts'])
      .where('l.invoice_id', '=', inv.id)
      .execute();
    const accountOf = await this.concessionAccountsFor(
      trx,
      lines.flatMap((l) => l.concession_parts.map((p) => p.concessionId)),
    );
    const fine = n(inv.fine_minor) - n(inv.fine_waived_minor);
    const net = n(inv.gross_minor) - n(inv.concession_minor);
    await trx
      .updateTable('app.fee_invoice')
      .set({
        cancelled_at: new Date(),
        cancel_reason: reason,
        status: 'cancelled',
        updated_at: new Date(),
      })
      .where('id', '=', inv.id)
      .execute();
    const entryLines = [
      ...lines.map((l) => ({
        account: ACCOUNTS.feeIncome(l.head_id, l.name),
        amountMinor: n(l.gross_minor),
      })),
      ...lines.flatMap((l) =>
        l.concession_parts.map((p) => ({
          account: accountOf(p.concessionId),
          amountMinor: -p.amountMinor,
        })),
      ),
      ...(fine > 0 ? [{ account: ACCOUNTS.fineIncome, amountMinor: fine }] : []),
      { account: ACCOUNTS.receivable, amountMinor: -(net + fine) },
    ];
    if (net + fine > 0 || n(inv.gross_minor) > 0)
      await this.ledger.post(trx, {
        tenantId,
        branchId: inv.branch_id,
        kind: 'invoice_cancelled',
        occurredOn: today,
        memo: `Cancelled: ${inv.title}`,
        sourceType: 'fee_invoice',
        sourceId: inv.id,
        idempotencyKey: `cancel:${inv.id}`,
        currency: inv.currency,
        userId,
        lines: entryLines,
      });
  }

  async waiveFine(
    trx: TenantTrx,
    tenantId: string,
    invoiceId: string,
    amountMinor: number,
    userId: string | null,
    today: string,
  ) {
    const inv = (await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('id', '=', invoiceId)
      .forUpdate()
      .executeTakeFirst()) as InvoiceRow | undefined;
    if (!inv) throw notFound('Invoice');
    if (amountMinor > owed(inv).fine)
      throw badRequest('waiver_too_large', 'That is more than the unpaid fine');
    await trx
      .updateTable('app.fee_invoice')
      .set({ fine_waived_minor: n(inv.fine_waived_minor) + amountMinor, updated_at: new Date() })
      .where('id', '=', inv.id)
      .execute();
    await this.fixStatus(trx, inv.id);
    await this.ledger.post(trx, {
      tenantId,
      branchId: inv.branch_id,
      kind: 'fine_waived',
      occurredOn: today,
      memo: `Fine waived: ${inv.title}`,
      sourceType: 'fee_invoice',
      sourceId: inv.id,
      idempotencyKey: `waive:${inv.id}:${n(inv.fine_waived_minor) + amountMinor}`,
      currency: inv.currency,
      userId,
      lines: [
        { account: ACCOUNTS.fineIncome, amountMinor },
        { account: ACCOUNTS.receivable, amountMinor: -amountMinor },
      ],
    });
    return inv;
  }

  // ---------------------------------------------------------------- payments

  /** The next receipt number of the financial year (fee payments and canteen top-ups). */
  async nextReceipt(trx: TenantTrx, tenantId: string, paidOn: string, country: string) {
    const s = await this.settings(trx);
    const fy = financialYear(paidOn, this.fyStart(s.fyStartMonth, country));
    const r = await trx
      .insertInto('app.receipt_counter')
      .values({ tenant_id: tenantId, fy, last_no: 1 })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'fy'])
          .doUpdateSet({ last_no: sql`app.receipt_counter.last_no + 1` }),
      )
      .returning('last_no')
      .executeTakeFirstOrThrow();
    return receiptNumber(s.receiptPrefix, fy, r.last_no);
  }

  /**
   * Records a payment once (by idempotency key, and by gateway reference), allocates it,
   * gives it a receipt number, posts it and queues the receipt message.
   */
  async recordPayment(trx: TenantTrx, p: PaymentInput & { country: string }) {
    const prior = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where((eb) =>
        p.account && p.gatewayRef
          ? eb.or([
              eb('idempotency_key', '=', p.idempotencyKey),
              eb.and([
                eb('gateway_account_id', '=', p.account.id),
                eb('gateway_ref', '=', p.gatewayRef),
              ]),
            ])
          : eb('idempotency_key', '=', p.idempotencyKey),
      )
      .executeTakeFirst();
    if (prior) return { payment: prior, created: false };
    if (!Number.isSafeInteger(p.amountMinor) || p.amountMinor <= 0)
      throw badRequest('bad_amount', 'The amount must be more than zero');

    const student = await trx
      .selectFrom('app.student')
      .select(['id', 'branch_id', 'full_name'])
      .where('id', '=', p.studentId)
      .executeTakeFirst();
    if (!student) throw notFound('Student');
    // Lock the student's open invoices so two payments cannot allocate the same rupee.
    await trx
      .selectFrom('app.fee_invoice')
      .select('id')
      .where('student_id', '=', student.id)
      .where('status', 'in', ['open', 'partly_paid'])
      .forUpdate()
      .execute();
    const all = await this.openInvoices(trx, student.id);
    await this.levyFines(trx, p.tenantId, all, p.paidOn, p.userId ?? null);
    const invoices = await this.openInvoices(trx, student.id, p.invoiceIds);
    if (
      p.invoiceIds?.length &&
      invoices.length !== new Set(p.invoiceIds).size &&
      p.source === 'manual'
    )
      throw badRequest('invoice_not_open', 'One of the chosen invoices is not open');
    const { allocations, advanceMinor } = allocatePayment(
      invoices.map((i) => ({
        id: i.id,
        dueOn: i.due_on,
        principalOutstanding: owed(i).principal,
        fineOutstanding: owed(i).fine,
      })),
      p.amountMinor,
    );
    const receiptNo = await this.nextReceipt(trx, p.tenantId, p.paidOn, p.country);
    const payment = await trx
      .insertInto('app.fee_payment')
      .values({
        tenant_id: p.tenantId,
        branch_id: student.branch_id,
        student_id: student.id,
        amount_minor: p.amountMinor,
        currency: p.currency,
        mode: p.mode,
        method: p.method,
        source: p.source,
        gateway_account_id: p.account?.id ?? null,
        gateway_ref: p.gatewayRef ?? null,
        checkout_id: p.checkoutId ?? null,
        paid_on: p.paidOn,
        reference: p.reference ?? null,
        note: p.note ?? null,
        receipt_no: receiptNo,
        advance_minor: advanceMinor,
        idempotency_key: p.idempotencyKey,
        received_by_user_id: p.userId ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.applyAllocations(trx, p.tenantId, payment.id, allocations, 'payment');

    const allocated = p.amountMinor - advanceMinor;
    const fee = p.mode === 'platform' ? Math.min(p.platformFeeMinor ?? 0, p.amountMinor) : 0;
    await this.ledger.post(trx, {
      tenantId: p.tenantId,
      branchId: student.branch_id,
      kind: 'payment',
      occurredOn: p.paidOn,
      memo: `Fee payment ${receiptNo}: ${student.full_name}`,
      sourceType: 'fee_payment',
      sourceId: payment.id,
      mode: p.mode,
      idempotencyKey: `payment:${payment.id}`,
      currency: p.currency,
      userId: p.userId ?? null,
      lines: [
        { account: this.moneyAccount(p, p.account), amountMinor: p.amountMinor - fee },
        ...(fee ? [{ account: ACCOUNTS.platformFees, amountMinor: fee }] : []),
        ...(allocated ? [{ account: ACCOUNTS.receivable, amountMinor: -allocated }] : []),
        ...(advanceMinor ? [{ account: ACCOUNTS.advances, amountMinor: -advanceMinor }] : []),
      ],
    });
    const s = await this.settings(trx);
    await this.notifications.queueForGuardians(trx, p.tenantId, [
      {
        studentId: student.id,
        kind: 'fee_receipt',
        params: {
          organisation: p.tenantName,
          amount: formatMoney(p.amountMinor, p.currency),
          receipt: receiptNo,
          date: p.paidOn,
        },
        dedupeKey: `feercpt:${payment.id}`,
        channels: s.reminderChannels.includes('email') ? ['in_app', 'email'] : ['in_app'],
      },
    ]);
    return { payment, created: true };
  }

  /** Writes allocation rows (signed) and moves the invoices' paid amounts. */
  private async applyAllocations(
    trx: TenantTrx,
    tenantId: string,
    paymentId: string,
    allocations: { invoiceId: string; fineMinor: number; principalMinor: number }[],
    kind: 'payment' | 'advance' | 'refund' | 'bounce',
  ) {
    const sign = kind === 'refund' || kind === 'bounce' ? -1 : 1;
    const real = allocations.filter((a) => a.fineMinor + a.principalMinor > 0);
    if (!real.length) return;
    await trx
      .insertInto('app.fee_allocation')
      .values(
        real.map((a) => ({
          tenant_id: tenantId,
          payment_id: paymentId,
          invoice_id: a.invoiceId,
          kind,
          fine_minor: sign * a.fineMinor,
          principal_minor: sign * a.principalMinor,
        })),
      )
      .execute();
    for (const a of real) {
      await trx
        .updateTable('app.fee_invoice')
        .set({
          paid_fine_minor: sql`paid_fine_minor + ${sign * a.fineMinor}`,
          paid_principal_minor: sql`paid_principal_minor + ${sign * a.principalMinor}`,
          updated_at: new Date(),
        })
        .where('id', '=', a.invoiceId)
        .execute();
      await this.fixStatus(trx, a.invoiceId);
    }
  }

  /** Net amounts a payment still covers per invoice, oldest first. */
  private async netAllocations(trx: TenantTrx, paymentId: string) {
    const rows = await trx
      .selectFrom('app.fee_allocation')
      .select(['id', 'invoice_id', 'fine_minor', 'principal_minor'])
      .where('payment_id', '=', paymentId)
      .orderBy('id')
      .execute();
    const by = new Map<
      string,
      { invoiceId: string; fineMinor: number; principalMinor: number; order: number }
    >();
    for (const r of rows) {
      const a = by.get(r.invoice_id) ?? {
        invoiceId: r.invoice_id,
        fineMinor: 0,
        principalMinor: 0,
        order: 0,
      };
      a.fineMinor += n(r.fine_minor);
      a.principalMinor += n(r.principal_minor);
      if (n(r.fine_minor) + n(r.principal_minor) > 0) a.order = Number(r.id);
      by.set(r.invoice_id, a);
    }
    return [...by.values()].filter((a) => a.fineMinor + a.principalMinor > 0);
  }

  /** Uses a student's unused advances on their open invoices, oldest first. */
  async applyAdvance(
    trx: TenantTrx,
    tenantId: string,
    studentId: string,
    userId: string | null,
    today: string,
  ) {
    const payments = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('student_id', '=', studentId)
      .where('status', '=', 'succeeded')
      .whereRef('advance_used_minor', '<', 'advance_minor')
      .orderBy('created_at')
      .forUpdate()
      .execute();
    let used = 0;
    for (const p of payments) {
      const free = n(p.advance_minor) - n(p.advance_used_minor);
      const invoices = await this.openInvoices(trx, studentId);
      if (!invoices.length) break;
      const { allocations, advanceMinor } = allocatePayment(
        invoices.map((i) => ({
          id: i.id,
          dueOn: i.due_on,
          principalOutstanding: owed(i).principal,
          fineOutstanding: owed(i).fine,
        })),
        free,
      );
      const take = free - advanceMinor;
      if (take <= 0) continue;
      await this.applyAllocations(trx, tenantId, p.id, allocations, 'advance');
      await trx
        .updateTable('app.fee_payment')
        .set({ advance_used_minor: n(p.advance_used_minor) + take })
        .where('id', '=', p.id)
        .execute();
      await this.ledger.post(trx, {
        tenantId,
        branchId: p.branch_id,
        kind: 'advance_used',
        occurredOn: today,
        memo: `Advance from ${p.receipt_no} used`,
        sourceType: 'fee_payment',
        sourceId: p.id,
        idempotencyKey: `advance:${p.id}:${n(p.advance_used_minor) + take}`,
        currency: p.currency,
        userId,
        lines: [
          { account: ACCOUNTS.advances, amountMinor: take },
          { account: ACCOUNTS.receivable, amountMinor: -take },
        ],
      });
      used += take;
    }
    return used;
  }

  /**
   * Refunds part or all of a payment: unused advance first, then the newest allocations.
   * Through the gateway it came from, or recorded as paid back by hand.
   */
  async refund(
    trx: TenantTrx,
    r: {
      tenantId: string;
      paymentId: string;
      amountMinor: number;
      method: 'gateway' | 'manual';
      reason: string;
      reference: string | null;
      idempotencyKey: string;
      userId: string | null;
      today: string;
    },
  ) {
    const prior = await trx
      .selectFrom('app.fee_refund')
      .selectAll()
      .where('idempotency_key', '=', r.idempotencyKey)
      .executeTakeFirst();
    if (prior) return prior;
    const p = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('id', '=', r.paymentId)
      .forUpdate()
      .executeTakeFirst();
    if (!p) throw notFound('Payment');
    if (p.status !== 'succeeded')
      throw conflict('payment_bounced', 'This payment bounced; there is nothing to refund');
    const left = n(p.amount_minor) - n(p.refunded_minor);
    if (r.amountMinor <= 0 || r.amountMinor > left)
      throw badRequest('refund_too_large', 'The refund is more than what is left of this payment');
    let account: GatewayAccountRow | null = null;
    if (r.method === 'gateway') {
      if (!p.gateway_account_id || !p.gateway_ref)
        throw badRequest('not_online', 'Only online payments can be refunded through a gateway');
      account = await this.account(trx, p.gateway_account_id);
    }
    const fromAdvance = Math.min(r.amountMinor, n(p.advance_minor) - n(p.advance_used_minor));
    const { reversed, fromAdvanceMinor } = reverseAllocations(
      await this.netAllocations(trx, p.id),
      r.amountMinor - fromAdvance,
    );
    if (fromAdvanceMinor > 0)
      throw conflict('refund_unallocated', 'This refund does not match the payment’s allocations');
    await this.applyAllocations(trx, r.tenantId, p.id, reversed, 'refund');
    await trx
      .updateTable('app.fee_payment')
      .set({
        refunded_minor: n(p.refunded_minor) + r.amountMinor,
        advance_used_minor: n(p.advance_used_minor) + fromAdvance,
      })
      .where('id', '=', p.id)
      .execute();
    let gatewayRef: string | null = null;
    let status: 'succeeded' | 'processing' = 'succeeded';
    if (account) {
      const res = await this.gateway(account).refund(
        this.creds(account),
        p.gateway_ref!,
        r.amountMinor,
        r.idempotencyKey,
      );
      gatewayRef = res.ref;
      status = res.status;
    }
    const refund = await trx
      .insertInto('app.fee_refund')
      .values({
        tenant_id: r.tenantId,
        payment_id: p.id,
        amount_minor: r.amountMinor,
        method: r.method,
        status,
        reason: r.reason,
        reference: r.reference,
        gateway_ref: gatewayRef,
        idempotency_key: r.idempotencyKey,
        reversed: JSON.stringify(reversed),
        advance_minor: fromAdvance,
        created_by_user_id: r.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const back = r.amountMinor - fromAdvance;
    await this.ledger.post(trx, {
      tenantId: r.tenantId,
      branchId: p.branch_id,
      kind: 'refund',
      occurredOn: r.today,
      memo: `Refund of ${p.receipt_no}: ${r.reason}`,
      sourceType: 'fee_refund',
      sourceId: refund.id,
      mode: p.mode,
      idempotencyKey: `refund:${refund.id}`,
      currency: p.currency,
      userId: r.userId,
      lines: [
        ...(back ? [{ account: ACCOUNTS.receivable, amountMinor: back }] : []),
        ...(fromAdvance ? [{ account: ACCOUNTS.advances, amountMinor: fromAdvance }] : []),
        { account: this.moneyAccount(p, account), amountMinor: -r.amountMinor },
      ],
    });
    return refund;
  }

  /** A gateway reported a refund failed: the money never left, so undo it exactly. */
  async refundFailed(trx: TenantTrx, tenantId: string, refundRef: string, today: string) {
    const r = await trx
      .selectFrom('app.fee_refund')
      .selectAll()
      .where('gateway_ref', '=', refundRef)
      .forUpdate()
      .executeTakeFirst();
    if (!r || r.status === 'failed') return false;
    const p = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('id', '=', r.payment_id)
      .forUpdate()
      .executeTakeFirstOrThrow();
    await this.applyAllocations(trx, tenantId, p.id, r.reversed, 'payment');
    await trx
      .updateTable('app.fee_payment')
      .set({
        refunded_minor: n(p.refunded_minor) - n(r.amount_minor),
        advance_used_minor: n(p.advance_used_minor) - n(r.advance_minor),
      })
      .where('id', '=', p.id)
      .execute();
    await trx
      .updateTable('app.fee_refund')
      .set({ status: 'failed' })
      .where('id', '=', r.id)
      .execute();
    const entry = await trx
      .selectFrom('app.ledger_entry')
      .select('id')
      .where('source_type', '=', 'fee_refund')
      .where('source_id', '=', r.id)
      .where('reverses_entry_id', 'is', null)
      .executeTakeFirst();
    if (entry)
      await this.ledger.reverse(trx, entry.id, {
        memo: `Refund failed at the gateway (${p.receipt_no})`,
        occurredOn: today,
      });
    return true;
  }

  /** A cheque came back unpaid: undo its allocations and posting; optionally charge for it. */
  async bounce(
    trx: TenantTrx,
    t: { tenantId: string; currency: string; userId: string | null; today: string },
    paymentId: string,
    chargeMinor: number,
  ) {
    const p = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('id', '=', paymentId)
      .forUpdate()
      .executeTakeFirst();
    if (!p) throw notFound('Payment');
    if (p.method !== 'cheque') throw badRequest('not_cheque', 'Only cheque payments can bounce');
    if (p.status !== 'succeeded')
      throw conflict('already_bounced', 'This cheque is already marked as bounced');
    if (n(p.refunded_minor) > 0)
      throw conflict('refunded', 'This payment has refunds; it cannot bounce');
    await this.applyAllocations(
      trx,
      t.tenantId,
      p.id,
      await this.netAllocations(trx, p.id),
      'bounce',
    );
    await trx
      .updateTable('app.fee_payment')
      .set({ status: 'bounced', bounced_at: new Date(), advance_used_minor: p.advance_minor })
      .where('id', '=', p.id)
      .execute();
    const entry = await trx
      .selectFrom('app.ledger_entry')
      .select('id')
      .where('idempotency_key', '=', `payment:${p.id}`)
      .executeTakeFirstOrThrow();
    // Advances already used stay used: undo their entries too.
    const advanceEntries = await trx
      .selectFrom('app.ledger_entry')
      .select('id')
      .where('source_type', '=', 'fee_payment')
      .where('source_id', '=', p.id)
      .where('kind', '=', 'advance_used')
      .execute();
    for (const e of [entry, ...advanceEntries])
      await this.ledger.reverse(trx, e.id, {
        memo: `Cheque bounced: ${p.receipt_no}`,
        occurredOn: t.today,
        userId: t.userId,
        kind: 'bounce',
      });
    if (chargeMinor > 0) {
      const head = await trx
        .insertInto('app.fee_head')
        .values({ tenant_id: t.tenantId, name: 'Cheque bounce charge' })
        .onConflict((oc) => oc.columns(['tenant_id', 'name']).doUpdateSet({ archived_at: null }))
        .returning(['id', 'name'])
        .executeTakeFirstOrThrow();
      await this.addInvoice(trx, t, {
        studentId: p.student_id,
        branchId: p.branch_id,
        headId: head.id,
        headName: head.name,
        title: `Cheque bounce charge (${p.receipt_no})`,
        amountMinor: chargeMinor,
        dueOn: t.today,
      });
    }
    return p;
  }

  // ---------------------------------------------------------------- audit helper

  record(
    trx: TenantTrx,
    ctx: RequestContext | null,
    action: string,
    target: { type: string; id: string },
    meta: Record<string, unknown>,
  ) {
    return this.audit.record(trx, ctx, action, target, meta);
  }

  assertAmount(minor: unknown) {
    if (typeof minor !== 'number' || !Number.isSafeInteger(minor) || minor <= 0)
      throw new AppError(
        400,
        'bad_amount',
        'The amount must be a whole number of minor units, more than zero',
      );
    return minor;
  }
}
