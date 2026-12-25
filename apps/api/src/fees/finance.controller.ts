import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { tallyXml, type TallyVoucher } from '@edusaas/data-jobs';
import {
  addDays,
  daysBetween,
  EXPENSE_CATEGORIES,
  minorDigits,
  PAYOUT_PURPOSES,
} from '@edusaas/domain';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { FeatureFlags } from '../flags/feature-flags.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { branchTarget, major, minor, sendTable, tenantOf } from './fee-common';
import { FeeEventsService } from './fee-events.service';
import { FeesService, type GatewayAccountRow, n, P, PLATFORM_FLAG } from './fees.service';
import { ACCOUNTS, LedgerService } from './ledger.service';

const RECEIPT_KINDS = new Set(['payment', 'settlement']);
const PAYMENT_KINDS = new Set(['expense', 'payout', 'refund']);

/**
 * Finance (ADR 0010 §5, §7–8, §10): the ledger's trial balance and account
 * statements, the platform balance and deposits, expenses, payouts with two-person
 * approval, reconciliation runs and Tally/Excel/CSV exports. Everything here is the
 * `finance` module.
 */
@Controller('v1/finance')
export class FinanceController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly fees: FeesService,
    private readonly ledger: LedgerService,
    private readonly events: FeeEventsService,
    private readonly flags: FeatureFlags,
  ) {}

  private range(q: { from?: string; to?: string }, tz: string) {
    const to = q.to ?? this.fees.today(tz);
    const from = q.from ?? `${to.slice(0, 7)}-01`;
    if (from > to) throw badRequest('bad_range', 'The start date is after the end date');
    if (daysBetween(from, to) > 800) throw badRequest('range_too_long', 'At most 800 days');
    return { from, to };
  }

  private async platformOn(ctx: RequestContext) {
    return this.flags.isOn(requireTenant(ctx).tenantId, PLATFORM_FLAG);
  }

  // ---------------------------------------------------------------- ledger

  @Get('trial-balance')
  @RequirePermission(P.LEDGER)
  async trialBalance(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = this.range(
      parse(z.object({ from: isoDate.optional(), to: isoDate.optional() }), q),
      requireTenant(ctx).timezone,
    );
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.ledger_account as a')
        .leftJoin('app.ledger_posting as p', 'p.account_id', 'a.id')
        .leftJoin('app.ledger_entry as e', 'e.id', 'p.entry_id')
        .select(['a.id', 'a.key', 'a.name', 'a.type'])
        .select([
          sql<string>`coalesce(sum(p.amount_minor) filter (where e.occurred_on < ${f.from}), 0)`.as(
            'opening',
          ),
          sql<string>`coalesce(sum(p.amount_minor) filter (where e.occurred_on between ${f.from} and ${f.to} and p.amount_minor > 0), 0)`.as(
            'debit',
          ),
          sql<string>`coalesce(-sum(p.amount_minor) filter (where e.occurred_on between ${f.from} and ${f.to} and p.amount_minor < 0), 0)`.as(
            'credit',
          ),
        ])
        .groupBy(['a.id', 'a.key', 'a.name', 'a.type'])
        .orderBy('a.type')
        .orderBy('a.name')
        .execute();
      const accounts = rows.map((r) => {
        const opening = n(r.opening);
        const debit = n(r.debit);
        const credit = n(r.credit);
        return {
          id: r.id,
          key: r.key,
          name: r.name,
          type: r.type,
          openingMinor: opening,
          debitMinor: debit,
          creditMinor: credit,
          closingMinor: opening + debit - credit,
        };
      });
      return {
        from: f.from,
        to: f.to,
        currency: requireTenant(ctx).currency,
        accounts,
        totals: {
          debitMinor: accounts.reduce((s, a) => s + a.debitMinor, 0),
          creditMinor: accounts.reduce((s, a) => s + a.creditMinor, 0),
        },
      };
    });
  }

  @Get('accounts/:ledgerAccountId/statement')
  @RequirePermission(P.LEDGER)
  async statement(
    @Param('ledgerAccountId') id: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const aid = parse(uuid, id);
    const f = this.range(
      parse(z.object({ from: isoDate.optional(), to: isoDate.optional() }), q),
      requireTenant(ctx).timezone,
    );
    return this.db.run(ctx, async (trx) => {
      const a = await trx
        .selectFrom('app.ledger_account')
        .selectAll()
        .where('id', '=', aid)
        .executeTakeFirst();
      if (!a) throw notFound('Account');
      const opening = await trx
        .selectFrom('app.ledger_posting as p')
        .innerJoin('app.ledger_entry as e', 'e.id', 'p.entry_id')
        .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('p.amount_minor'), eb.val('0')).as('t'))
        .where('p.account_id', '=', aid)
        .where('e.occurred_on', '<', f.from)
        .executeTakeFirstOrThrow();
      const lines = await trx
        .selectFrom('app.ledger_posting as p')
        .innerJoin('app.ledger_entry as e', 'e.id', 'p.entry_id')
        .select([
          'e.id as entry_id',
          'e.occurred_on',
          'e.kind',
          'e.memo',
          'e.mode',
          'e.reverses_entry_id',
          'p.amount_minor',
        ])
        .where('p.account_id', '=', aid)
        .where('e.occurred_on', '>=', f.from)
        .where('e.occurred_on', '<=', f.to)
        .orderBy('e.occurred_on')
        .orderBy('p.id')
        .limit(5000)
        .execute();
      let running = n(opening.t);
      return {
        account: { id: a.id, key: a.key, name: a.name, type: a.type },
        from: f.from,
        to: f.to,
        openingMinor: n(opening.t),
        lines: lines.map((l) => {
          running += n(l.amount_minor);
          return {
            entryId: l.entry_id,
            occurredOn: l.occurred_on,
            kind: l.kind,
            memo: l.memo,
            mode: l.mode,
            reversal: !!l.reverses_entry_id,
            amountMinor: n(l.amount_minor),
            balanceMinor: running,
          };
        }),
        closingMinor: running,
      };
    });
  }

  @Get('platform-balance')
  @RequirePermission(P.LEDGER)
  async platformBalance(@Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => ({
      enabled: await this.platformOn(ctx),
      currency: t.currency,
      balanceMinor: await this.ledger.platformBalance(trx, t.currency),
    }));
  }

  // ---------------------------------------------------------------- deposits (platform mode)

  @Get('deposits')
  @RequirePermission(P.LEDGER)
  async deposits(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.deposit')
        .selectAll()
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return {
        deposits: rows.map((d) => ({
          id: d.id,
          amountMinor: n(d.amount_minor),
          currency: d.currency,
          reference: d.reference,
          note: d.note,
          createdAt: d.created_at,
        })),
      };
    });
  }

  @Post('deposits')
  @RequirePermission(P.PAYOUT_CREATE)
  async addDeposit(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ amountMinor: minor, reference: text(120), note: optText(300) }),
      body,
    );
    if (!(await this.platformOn(ctx)))
      throw new AppError(
        403,
        'platform_mode_off',
        'Platform mode is not enabled for this organisation',
      );
    if (!this.authz.can(ctx, P.PAYOUT_CREATE, branchTarget(null))) throw forbidden();
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const d = await trx
        .insertInto('app.deposit')
        .values({
          tenant_id: t.tenantId,
          amount_minor: b.amountMinor,
          currency: t.currency,
          reference: b.reference,
          note: b.note || null,
          created_by_user_id: t.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.ledger.post(trx, {
        tenantId: t.tenantId,
        kind: 'deposit',
        occurredOn: this.fees.today(t.timezone),
        memo: `Deposit ${b.reference}`,
        sourceType: 'deposit',
        sourceId: d.id,
        mode: 'platform',
        idempotencyKey: `deposit:${d.id}`,
        currency: t.currency,
        userId: t.userId,
        lines: [
          { account: ACCOUNTS.platformBalance, amountMinor: b.amountMinor },
          { account: ACCOUNTS.bank, amountMinor: -b.amountMinor },
        ],
      });
      await this.fees.record(
        trx,
        ctx,
        'finance.deposit_recorded',
        { type: 'deposit', id: d.id },
        b,
      );
      return { id: d.id, balanceMinor: await this.ledger.platformBalance(trx, t.currency) };
    });
  }

  // ---------------------------------------------------------------- expenses

  @Get('expenses')
  @RequirePermission(P.EXPENSES)
  async expenses(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = this.range(
      parse(z.object({ from: isoDate.optional(), to: isoDate.optional() }), q),
      requireTenant(ctx).timezone,
    );
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.expense')
        .selectAll()
        .where('spent_on', '>=', f.from)
        .where('spent_on', '<=', f.to)
        .orderBy('spent_on', 'desc')
        .orderBy('created_at', 'desc')
        .execute();
      const live = rows.filter(
        (e) => !e.voided_at && this.authz.can(ctx, P.EXPENSES, branchTarget(e.branch_id)),
      );
      return {
        from: f.from,
        to: f.to,
        categories: EXPENSE_CATEGORIES,
        expenses: rows
          .filter((e) => this.authz.can(ctx, P.EXPENSES, branchTarget(e.branch_id)))
          .map((e) => ({
            id: e.id,
            branchId: e.branch_id,
            category: e.category,
            amountMinor: n(e.amount_minor),
            currency: e.currency,
            spentOn: e.spent_on,
            paidFrom: e.paid_from,
            payee: e.payee,
            reference: e.reference,
            note: e.note,
            voided: !!e.voided_at,
            voidReason: e.void_reason,
          })),
        totalMinor: live.reduce((s, e) => s + n(e.amount_minor), 0),
      };
    });
  }

  @Post('expenses')
  @RequirePermission(P.EXPENSES)
  async addExpense(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        category: z.enum(EXPENSE_CATEGORIES),
        amountMinor: minor,
        spentOn: isoDate,
        paidFrom: z.enum(['cash', 'bank']),
        payee: optText(120),
        reference: optText(120),
        note: optText(300),
        branchId: uuid.nullable().optional(),
      }),
      body,
    );
    if (!this.authz.can(ctx, P.EXPENSES, branchTarget(b.branchId ?? null))) throw forbidden();
    const t = tenantOf(ctx);
    if (b.spentOn > this.fees.today(t.timezone))
      throw badRequest('future_date', 'The date cannot be in the future');
    return this.db.run(ctx, async (trx) => {
      const e = await trx
        .insertInto('app.expense')
        .values({
          tenant_id: t.tenantId,
          branch_id: b.branchId ?? null,
          category: b.category,
          amount_minor: b.amountMinor,
          currency: t.currency,
          spent_on: b.spentOn,
          paid_from: b.paidFrom,
          payee: b.payee || null,
          reference: b.reference || null,
          note: b.note || null,
          created_by_user_id: t.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.ledger.post(trx, {
        tenantId: t.tenantId,
        branchId: b.branchId ?? null,
        kind: 'expense',
        occurredOn: b.spentOn,
        memo: `${b.category.replace(/_/g, ' ')}${b.payee ? `: ${b.payee}` : ''}`,
        sourceType: 'expense',
        sourceId: e.id,
        mode: 'bypass',
        idempotencyKey: `expense:${e.id}`,
        currency: t.currency,
        userId: t.userId,
        lines: [
          { account: ACCOUNTS.expense(b.category), amountMinor: b.amountMinor },
          {
            account: b.paidFrom === 'cash' ? ACCOUNTS.cash : ACCOUNTS.bank,
            amountMinor: -b.amountMinor,
          },
        ],
      });
      await this.fees.record(
        trx,
        ctx,
        'finance.expense_recorded',
        { type: 'expense', id: e.id },
        b,
      );
      return { id: e.id };
    });
  }

  /** Voiding posts a reversal; the expense stays on record. */
  @Post('expenses/:expenseId/void')
  @RequirePermission(P.EXPENSES)
  async voidExpense(
    @Param('expenseId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const eid = parse(uuid, id);
    const b = parse(z.object({ reason: text(300) }), body);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const e = await trx
        .selectFrom('app.expense')
        .selectAll()
        .where('id', '=', eid)
        .forUpdate()
        .executeTakeFirst();
      if (!e) throw notFound('Expense');
      if (!this.authz.can(ctx, P.EXPENSES, branchTarget(e.branch_id))) throw forbidden();
      if (e.voided_at) throw conflict('already_voided', 'This expense is already void');
      await trx
        .updateTable('app.expense')
        .set({ voided_at: new Date(), void_reason: b.reason })
        .where('id', '=', eid)
        .execute();
      const entry = await trx
        .selectFrom('app.ledger_entry')
        .select('id')
        .where('idempotency_key', '=', `expense:${eid}`)
        .executeTakeFirstOrThrow();
      await this.ledger.reverse(trx, entry.id, {
        memo: `Void: ${b.reason}`,
        occurredOn: this.fees.today(t.timezone),
        userId: t.userId,
      });
      await this.fees.record(trx, ctx, 'finance.expense_voided', { type: 'expense', id: eid }, b);
      return { id: eid, voided: true };
    });
  }

  // ---------------------------------------------------------------- payouts (§8)

  private payoutView(
    p: Record<string, unknown> & { amount_minor: string },
    userId: string,
    canApprove: boolean,
  ) {
    return {
      id: p.id as string,
      branchId: p.branch_id as string | null,
      purpose: p.purpose as string,
      payeeName: p.payee_name as string,
      payeeAccount: p.payee_account as string | null,
      amountMinor: n(p.amount_minor),
      currency: p.currency as string,
      mode: p.mode as string,
      status: p.status as string,
      reference: p.reference as string | null,
      note: p.note as string | null,
      failureReason: p.failure_reason as string | null,
      createdAt: p.created_at as Date,
      decidedAt: p.decided_at as Date | null,
      paidAt: p.paid_at as Date | null,
      mine: p.created_by_user_id === userId,
      canDecide: canApprove && p.status === 'pending_approval' && p.created_by_user_id !== userId,
    };
  }

  /** Requesters and approvers both see the list (ledger.view), filtered to their branches. */
  @Get('payouts')
  @RequirePermission(P.LEDGER)
  async payouts(@Ctx() ctx: RequestContext) {
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.payout')
        .selectAll()
        .orderBy('created_at', 'desc')
        .limit(300)
        .execute();
      return {
        purposes: PAYOUT_PURPOSES,
        platformMode: await this.platformOn(ctx),
        balanceMinor: await this.ledger.platformBalance(trx, t.currency),
        payouts: rows
          .filter(
            (p) =>
              this.authz.can(ctx, P.PAYOUT_CREATE, branchTarget(p.branch_id)) ||
              this.authz.can(ctx, P.PAYOUT_APPROVE, branchTarget(p.branch_id)),
          )
          .map((p) =>
            this.payoutView(
              p,
              t.userId,
              this.authz.can(ctx, P.PAYOUT_APPROVE, branchTarget(p.branch_id)),
            ),
          ),
      };
    });
  }

  @Post('payouts')
  @RequirePermission(P.PAYOUT_CREATE)
  async createPayout(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        purpose: z.enum(PAYOUT_PURPOSES),
        payeeName: text(120),
        payeeAccount: optText(120),
        amountMinor: minor,
        mode: z.enum(['bypass', 'platform']).default('bypass'),
        reference: optText(120),
        note: optText(300),
        branchId: uuid.nullable().optional(),
      }),
      body,
    );
    if (!this.authz.can(ctx, P.PAYOUT_CREATE, branchTarget(b.branchId ?? null))) throw forbidden();
    if (b.mode === 'platform') {
      if (!(await this.platformOn(ctx)))
        throw new AppError(
          403,
          'platform_mode_off',
          'Platform mode is not enabled for this organisation',
        );
      if (!b.payeeAccount)
        throw badRequest('payee_account_required', 'A platform payout needs the payee account');
    }
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const p = await trx
        .insertInto('app.payout')
        .values({
          tenant_id: t.tenantId,
          branch_id: b.branchId ?? null,
          purpose: b.purpose,
          payee_name: b.payeeName,
          payee_account: b.payeeAccount || null,
          amount_minor: b.amountMinor,
          currency: t.currency,
          mode: b.mode,
          reference: b.reference || null,
          note: b.note || null,
          created_by_user_id: t.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.fees.record(
        trx,
        ctx,
        'finance.payout_created',
        { type: 'payout', id: p.id },
        { ...b, payeeAccount: b.payeeAccount ? 'set' : null },
      );
      return this.payoutView(p, t.userId, false);
    });
  }

  private async platformAccount(trx: TenantTrx) {
    const a = (await trx
      .selectFrom('app.gateway_account')
      .selectAll()
      .where('mode', '=', 'platform')
      .where('status', '=', 'active')
      .orderBy('created_at')
      .executeTakeFirst()) as GatewayAccountRow | undefined;
    if (!a) throw conflict('no_platform_account', 'No active platform gateway account');
    return a;
  }

  /**
   * The second person approves. Bypass payouts are recorded as paid from the bank;
   * platform payouts debit the platform balance first (the row lock and check constraint
   * refuse to take it below zero, however many approvals race) and then go to the gateway.
   */
  @Post('payouts/:payoutId/approve')
  @RequirePermission(P.PAYOUT_APPROVE)
  async approve(@Param('payoutId') id: string, @Ctx() ctx: RequestContext) {
    const pid = parse(uuid, id);
    const t = tenantOf(ctx);
    let simulated: { account: GatewayAccountRow; fails: boolean; ref: string } | null = null;
    const result = await this.db.run(ctx, async (trx) => {
      const p = await trx
        .selectFrom('app.payout')
        .selectAll()
        .where('id', '=', pid)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw notFound('Payout');
      if (!this.authz.can(ctx, P.PAYOUT_APPROVE, branchTarget(p.branch_id))) throw forbidden();
      if (p.status !== 'pending_approval')
        throw conflict('payout_decided', `This payout is ${p.status.replace('_', ' ')}`);
      if (p.created_by_user_id === t.userId)
        throw new AppError(403, 'same_person', 'Someone other than the requester must approve');
      const today = this.fees.today(t.timezone);
      const amount = n(p.amount_minor);
      const platform = p.mode === 'platform';
      if (platform && !(await this.platformOn(ctx)))
        throw new AppError(
          403,
          'platform_mode_off',
          'Platform mode is not enabled for this organisation',
        );
      const account = platform ? await this.platformAccount(trx) : null;
      await this.ledger.post(trx, {
        tenantId: t.tenantId,
        branchId: p.branch_id,
        kind: 'payout',
        occurredOn: today,
        memo: `Payout to ${p.payee_name}`,
        sourceType: 'payout',
        sourceId: p.id,
        mode: p.mode,
        idempotencyKey: `payout:${p.id}`,
        currency: p.currency,
        userId: t.userId,
        lines: [
          { account: ACCOUNTS.payout(p.purpose), amountMinor: amount },
          { account: platform ? ACCOUNTS.platformBalance : ACCOUNTS.bank, amountMinor: -amount },
        ],
      });
      let status: 'paid' | 'processing' = 'paid';
      let ref: string | null = null;
      if (account) {
        const res = await this.fees.gateway(account).payout(this.fees.creds(account), {
          payoutId: p.id,
          amountMinor: amount,
          currency: p.currency,
          payeeName: p.payee_name,
          payeeAccount: p.payee_account ?? '',
          idempotencyKey: `payout:${p.id}`,
        });
        status = res.status;
        ref = res.ref;
        if (account.provider === 'simulated')
          simulated = { account, fails: /fail/i.test(p.payee_account ?? ''), ref };
      }
      const updated = await trx
        .updateTable('app.payout')
        .set({
          status,
          decided_by_user_id: t.userId,
          decided_at: new Date(),
          gateway_account_id: account?.id ?? null,
          gateway_ref: ref,
          ...(status === 'paid' ? { paid_at: new Date() } : {}),
        })
        .where('id', '=', p.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.fees.record(
        trx,
        ctx,
        'finance.payout_approved',
        { type: 'payout', id: p.id },
        { amountMinor: amount, mode: p.mode, status },
      );
      return this.payoutView(updated, t.userId, false);
    });
    // The simulated gateway reports the outcome by webhook, after our commit, as a real one does.
    const sim = simulated as { account: GatewayAccountRow; fails: boolean; ref: string } | null;
    if (sim) {
      await this.events.deliverSimulated(sim.account, {
        id: `evt_${randomUUID()}`,
        type: sim.fails ? 'payout.failed' : 'payout.paid',
        ref: sim.ref,
        payoutId: pid,
        reason: sim.fails ? 'Beneficiary account rejected' : undefined,
      });
      const after = await this.db.run(ctx, (trx) =>
        trx.selectFrom('app.payout').selectAll().where('id', '=', pid).executeTakeFirstOrThrow(),
      );
      return this.payoutView(after, t.userId, false);
    }
    return result;
  }

  @Post('payouts/:payoutId/reject')
  @RequirePermission(P.PAYOUT_APPROVE)
  async reject(@Param('payoutId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const pid = parse(uuid, id);
    const b = parse(z.object({ reason: text(300) }), body);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const p = await trx
        .selectFrom('app.payout')
        .selectAll()
        .where('id', '=', pid)
        .forUpdate()
        .executeTakeFirst();
      if (!p) throw notFound('Payout');
      if (!this.authz.can(ctx, P.PAYOUT_APPROVE, branchTarget(p.branch_id))) throw forbidden();
      if (p.status !== 'pending_approval')
        throw conflict('payout_decided', `This payout is ${p.status.replace('_', ' ')}`);
      if (p.created_by_user_id === t.userId)
        throw new AppError(403, 'same_person', 'Someone other than the requester must decide');
      const updated = await trx
        .updateTable('app.payout')
        .set({
          status: 'rejected',
          decided_by_user_id: t.userId,
          decided_at: new Date(),
          failure_reason: b.reason,
        })
        .where('id', '=', pid)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.fees.record(trx, ctx, 'finance.payout_rejected', { type: 'payout', id: pid }, b);
      return this.payoutView(updated, t.userId, false);
    });
  }

  // ---------------------------------------------------------------- reconciliation (§7)

  @Get('reconciliation')
  @RequirePermission(P.LEDGER)
  async runs(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const accounts = await trx
        .selectFrom('app.gateway_account')
        .select(['id', 'label', 'provider', 'mode', 'status'])
        .orderBy('created_at')
        .execute();
      const runs = await trx
        .selectFrom('app.reconciliation_run as r')
        .innerJoin('app.gateway_account as a', 'a.id', 'r.account_id')
        .select([
          'r.id',
          'r.account_id',
          'a.label',
          'r.on_date',
          'r.status',
          'r.counts',
          'r.error',
          'r.finished_at',
        ])
        .orderBy('r.on_date', 'desc')
        .orderBy('a.label')
        .limit(200)
        .execute();
      return {
        accounts,
        runs: runs.map((r) => ({
          id: r.id,
          accountId: r.account_id,
          accountLabel: r.label,
          onDate: r.on_date,
          status: r.status,
          counts: r.counts,
          error: r.error,
          finishedAt: r.finished_at,
        })),
      };
    });
  }

  @Get('reconciliation/:reconciliationRunId')
  @RequirePermission(P.LEDGER)
  async run(@Param('reconciliationRunId') id: string, @Ctx() ctx: RequestContext) {
    const rid = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const r = await trx
        .selectFrom('app.reconciliation_run')
        .selectAll()
        .where('id', '=', rid)
        .executeTakeFirst();
      if (!r) throw notFound('Reconciliation run');
      const items = await trx
        .selectFrom('app.reconciliation_item as i')
        .leftJoin('app.fee_payment as p', 'p.id', 'i.payment_id')
        .select([
          'i.id',
          'i.outcome',
          'i.kind',
          'i.gateway_ref',
          'i.our_amount_minor',
          'i.gateway_amount_minor',
          'i.fee_minor',
          'i.tax_minor',
          'i.payment_id',
          'i.note',
          'p.receipt_no',
        ])
        .where('i.run_id', '=', rid)
        .orderBy('i.outcome')
        .execute();
      return {
        id: r.id,
        accountId: r.account_id,
        onDate: r.on_date,
        status: r.status,
        counts: r.counts,
        items: items.map((i) => ({
          id: i.id,
          outcome: i.outcome,
          kind: i.kind,
          gatewayRef: i.gateway_ref,
          ourAmountMinor: i.our_amount_minor === null ? null : n(i.our_amount_minor),
          gatewayAmountMinor: i.gateway_amount_minor === null ? null : n(i.gateway_amount_minor),
          feeMinor: n(i.fee_minor),
          taxMinor: n(i.tax_minor),
          paymentId: i.payment_id,
          receiptNo: i.receipt_no,
          note: i.note,
        })),
      };
    });
  }

  @Post('reconciliation')
  @RequirePermission(P.LEDGER)
  async runNow(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ accountId: uuid, date: isoDate.optional() }), body);
    const t = tenantOf(ctx);
    const date = b.date ?? addDays(this.fees.today(t.timezone), -1);
    if (date > this.fees.today(t.timezone))
      throw badRequest('future_date', 'Pick today or an earlier day');
    await this.db.run(ctx, async (trx) => {
      await this.fees.account(trx, b.accountId);
      await this.fees.record(
        trx,
        ctx,
        'finance.reconciliation_run',
        { type: 'gateway_account', id: b.accountId },
        { date },
      );
    });
    return this.events.reconcile(t.tenantId, b.accountId, date, t.userId);
  }

  // ---------------------------------------------------------------- exports (§10)

  @Get('export')
  @RequirePermission(P.EXPORT)
  async export(
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res() res: Response,
  ) {
    const f = parse(
      z.object({
        kind: z.enum(['journal', 'payments', 'expenses']),
        format: z.enum(['csv', 'xlsx', 'tally']).default('csv'),
        from: isoDate.optional(),
        to: isoDate.optional(),
      }),
      q,
    );
    const t = tenantOf(ctx);
    const r = this.range(f, t.timezone);
    if (f.format === 'tally' && f.kind !== 'journal')
      throw badRequest('tally_journal_only', 'Tally export is of the journal');
    const d = minorDigits(t.currency);
    const name = `${f.kind}-${r.from}-${r.to}`;
    await this.db.run(ctx, async (trx) => {
      await this.fees.record(
        trx,
        ctx,
        'finance.exported',
        { type: 'tenant', id: t.tenantId },
        { ...f, ...r },
      );
      if (f.kind === 'journal') {
        const rows = await trx
          .selectFrom('app.ledger_entry as e')
          .innerJoin('app.ledger_posting as p', 'p.entry_id', 'e.id')
          .innerJoin('app.ledger_account as a', 'a.id', 'p.account_id')
          .select([
            'e.id',
            'e.occurred_on',
            'e.kind',
            'e.memo',
            'e.mode',
            'a.name',
            'p.amount_minor',
            'p.currency',
          ])
          .where('e.occurred_on', '>=', r.from)
          .where('e.occurred_on', '<=', r.to)
          .orderBy('e.occurred_on')
          .orderBy('e.created_at')
          .orderBy('p.id')
          .execute();
        if (f.format === 'tally') {
          const vouchers = new Map<string, TallyVoucher>();
          for (const x of rows) {
            const v = vouchers.get(x.id) ?? {
              date: x.occurred_on,
              number: x.id.slice(0, 8),
              type: RECEIPT_KINDS.has(x.kind)
                ? 'Receipt'
                : PAYMENT_KINDS.has(x.kind)
                  ? 'Payment'
                  : 'Journal',
              narration: x.memo,
              postings: [],
            };
            v.postings.push({ ledger: x.name, amount: n(x.amount_minor) / 10 ** d });
            vouchers.set(x.id, v);
          }
          res.setHeader('content-type', 'application/xml; charset=utf-8');
          res.setHeader('content-disposition', `attachment; filename="${name}-tally.xml"`);
          res.setHeader('cache-control', 'private, no-store');
          res.send(tallyXml(t.name, [...vouchers.values()]));
          return;
        }
        sendTable(res, name, f.format, [
          ['Date', 'Entry', 'Kind', 'Memo', 'Mode', 'Account', 'Debit', 'Credit', 'Currency'],
          ...rows.map((x) => {
            const a = n(x.amount_minor);
            return [
              x.occurred_on,
              x.id,
              x.kind,
              x.memo,
              x.mode ?? '',
              x.name,
              a > 0 ? major(a, d) : '',
              a < 0 ? major(-a, d) : '',
              x.currency,
            ];
          }),
        ]);
      } else if (f.kind === 'payments') {
        const rows = await trx
          .selectFrom('app.fee_payment as p')
          .innerJoin('app.student as s', 's.id', 'p.student_id')
          .select([
            'p.receipt_no',
            'p.paid_on',
            's.full_name',
            's.admission_no',
            'p.amount_minor',
            'p.method',
            'p.mode',
            'p.status',
            'p.refunded_minor',
            'p.reference',
            'p.gateway_ref',
          ])
          .where('p.paid_on', '>=', r.from)
          .where('p.paid_on', '<=', r.to)
          .orderBy('p.paid_on')
          .orderBy('p.receipt_no')
          .execute();
        sendTable(res, name, f.format as 'csv' | 'xlsx', [
          [
            'Receipt',
            'Date',
            'Student',
            'Admission no.',
            'Amount',
            'Method',
            'Mode',
            'Status',
            'Refunded',
            'Reference',
            'Gateway ref',
          ],
          ...rows.map((x) => [
            x.receipt_no,
            x.paid_on,
            x.full_name,
            x.admission_no ?? '',
            major(n(x.amount_minor), d),
            x.method,
            x.mode,
            x.status,
            major(n(x.refunded_minor), d),
            x.reference ?? '',
            x.gateway_ref ?? '',
          ]),
        ]);
      } else {
        const rows = await trx
          .selectFrom('app.expense')
          .selectAll()
          .where('spent_on', '>=', r.from)
          .where('spent_on', '<=', r.to)
          .orderBy('spent_on')
          .execute();
        sendTable(res, name, f.format as 'csv' | 'xlsx', [
          ['Date', 'Category', 'Amount', 'Paid from', 'Payee', 'Reference', 'Note', 'Void'],
          ...rows.map((x) => [
            x.spent_on,
            x.category,
            major(n(x.amount_minor), d),
            x.paid_from,
            x.payee ?? '',
            x.reference ?? '',
            x.note ?? '',
            x.voided_at ? (x.void_reason ?? 'yes') : '',
          ]),
        ]);
      }
    });
  }
}
