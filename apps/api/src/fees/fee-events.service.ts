import { Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { addDays } from '@edusaas/domain';
import { AppError, notFound } from '../common/errors';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { FeesService, type GatewayAccountRow, n } from './fees.service';
import {
  type FeeGatewayEvent,
  SIMULATED_SIGNATURE_HEADER,
  SimulatedFeeGateway,
  type SimulatedEvent,
  type SettlementItem,
  WebhookSignatureError,
} from './gateways';
import { ACCOUNTS, LedgerService } from './ledger.service';
import { runOfPayslip, settlePayrollRun } from '../payroll/payroll-settle';
import { CanteenMoneyService } from '../canteen/canteen-money.service';

export interface TenantBasics {
  tenantId: string;
  name: string;
  currency: string;
  timezone: string;
  country: string;
}

/**
 * Gateway events and reconciliation (ADR 0010 §6–8). Webhooks are verified against the
 * account's own secret, stored raw once per event id, then processed in a separate
 * transaction, so a processing failure leaves the event on record for the gateway's
 * retry or for reconciliation.
 */
@Injectable()
export class FeeEventsService {
  private readonly logger = new Logger('FeeEvents');

  constructor(
    private readonly db: TenantDb,
    private readonly fees: FeesService,
    private readonly ledger: LedgerService,
    private readonly canteen: CanteenMoneyService,
  ) {}

  async tenant(trx: TenantTrx, tenantId: string): Promise<TenantBasics> {
    const t = await trx
      .selectFrom('app.tenant')
      .select(['tenant_id', 'name', 'currency', 'timezone', 'country'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!t) throw notFound('Organisation');
    return {
      tenantId: t.tenant_id,
      name: t.name,
      currency: t.currency,
      timezone: t.timezone,
      country: t.country,
    };
  }

  async handleWebhook(
    tenantId: string,
    accountId: string,
    raw: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ) {
    if (!raw?.length) throw new AppError(400, 'empty_body', 'Empty webhook');
    let eventRowId: string | null = null;
    let event = null as FeeGatewayEvent | null;
    try {
      await this.db.runAsSystem(tenantId, async (trx) => {
        const account = (await trx
          .selectFrom('app.gateway_account')
          .selectAll()
          .where('id', '=', accountId)
          .executeTakeFirst()) as GatewayAccountRow | undefined;
        if (!account) throw notFound('Gateway account');
        event = this.fees.gateway(account).parseWebhook(this.fees.creds(account), raw, headers);
        const row = await trx
          .insertInto('app.fee_webhook_event')
          .values({
            tenant_id: tenantId,
            account_id: account.id,
            event_id: event.eventId,
            event_type: event.kind,
            payload: JSON.stringify(JSON.parse(raw.toString('utf8'))),
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'account_id', 'event_id']).doNothing())
          .returning('id')
          .executeTakeFirst();
        if (row) eventRowId = row.id;
        else {
          // Seen before: process again only if it never finished.
          const prior = await trx
            .selectFrom('app.fee_webhook_event')
            .select(['id', 'status'])
            .where('account_id', '=', account.id)
            .where('event_id', '=', event.eventId)
            .executeTakeFirstOrThrow();
          if (prior.status === 'received' || prior.status === 'failed') eventRowId = prior.id;
        }
      });
    } catch (e) {
      if (e instanceof WebhookSignatureError || e instanceof SyntaxError)
        throw new AppError(401, 'bad_signature', 'Webhook signature check failed');
      throw e;
    }
    if (!eventRowId || !event) return { ok: true, duplicate: true };
    const id: string = eventRowId;
    const ev: FeeGatewayEvent = event;
    try {
      const status = await this.db.runAsSystem(tenantId, async (trx) => {
        const account = await this.fees.account(trx, accountId);
        const handled = await this.process(trx, await this.tenant(trx, tenantId), account, ev);
        await trx
          .updateTable('app.fee_webhook_event')
          .set({ status: handled ? 'processed' : 'ignored', processed_at: new Date(), error: null })
          .where('id', '=', id)
          .execute();
        return handled ? 'processed' : 'ignored';
      });
      this.fees.kick(tenantId);
      return { ok: true, status };
    } catch (e) {
      const message = (e as Error).message.slice(0, 500);
      this.logger.warn(`Fee webhook ${ev.eventId} for ${tenantId} failed: ${message}`);
      await this.db.runAsSystem(tenantId, (trx) =>
        trx
          .updateTable('app.fee_webhook_event')
          .set({ status: 'failed', error: message, processed_at: new Date() })
          .where('id', '=', id)
          .execute(),
      );
      // 200 with the failure recorded: retrying the same payload would fail the same way;
      // reconciliation recovers the payment from the settlement report.
      return { ok: false, status: 'failed' };
    }
  }

  /** Returns false for events with nothing to do. */
  async process(trx: TenantTrx, t: TenantBasics, account: GatewayAccountRow, e: FeeGatewayEvent) {
    const today = this.fees.today(t.timezone);
    switch (e.kind) {
      case 'payment.succeeded': {
        const checkout = e.checkoutId
          ? await trx
              .selectFrom('app.fee_checkout')
              .selectAll()
              .where('id', '=', e.checkoutId)
              .where('account_id', '=', account.id)
              .forUpdate()
              .executeTakeFirst()
          : undefined;
        if (!checkout) throw new Error('The payment does not belong to a checkout of this account');
        if (e.currency && e.currency !== checkout.currency)
          throw new Error('Currency does not match the checkout');
        // A canteen wallet top-up rides the same gateway flow (ADR 0016 section 4).
        if (checkout.purpose === 'canteen_topup') {
          await this.canteen.gatewayTopup(trx, t, account, checkout, {
            amountMinor: e.amountMinor,
            ref: e.paymentRef,
            source: 'webhook',
            paidOn: today,
          });
          return true;
        }
        const { payment } = await this.fees.recordPayment(trx, {
          tenantId: t.tenantId,
          tenantName: t.name,
          country: t.country,
          studentId: checkout.student_id!,
          amountMinor: e.amountMinor || n(checkout.amount_minor),
          currency: checkout.currency,
          mode: account.mode === 'platform' ? 'platform' : 'bypass',
          method: e.method,
          source: 'webhook',
          account,
          gatewayRef: e.paymentRef,
          checkoutId: checkout.id,
          invoiceIds: checkout.invoice_ids,
          paidOn: today,
          idempotencyKey: `gw:${account.id}:${e.paymentRef}`,
          platformFeeMinor: account.mode === 'platform' ? e.feeMinor : 0,
        });
        await trx
          .updateTable('app.fee_checkout')
          .set({ status: 'paid', payment_id: payment.id, gateway_ref: e.paymentRef })
          .where('id', '=', checkout.id)
          .execute();
        return true;
      }
      case 'payment.failed': {
        if (!e.checkoutId) return false;
        await trx
          .updateTable('app.fee_checkout')
          .set({ status: 'failed' })
          .where('id', '=', e.checkoutId)
          .where('status', '=', 'created')
          .execute();
        return true;
      }
      case 'refund.succeeded': {
        const r = await trx
          .updateTable('app.fee_refund')
          .set({ status: 'succeeded' })
          .where('gateway_ref', '=', e.refundRef)
          .where('status', '=', 'processing')
          .returning('id')
          .execute();
        return r.length > 0;
      }
      case 'refund.failed':
        return this.fees.refundFailed(trx, t.tenantId, e.refundRef, today);
      case 'payout.paid':
      case 'payout.failed':
        return this.payoutResult(
          trx,
          account,
          e.payoutRef,
          e.payoutId,
          e.kind === 'payout.paid',
          e.reason,
          today,
        );
      default:
        return false;
    }
  }

  /** A payout outcome known outside a webhook (an immediate answer or a failed call). */
  payoutResultById(
    account: GatewayAccountRow,
    ref: string,
    payoutId: string,
    paid: boolean,
    reason: string | null,
  ) {
    return this.db.runAsSystem(account.tenant_id, async (trx) => {
      const t = await this.tenant(trx, account.tenant_id);
      return this.payoutResult(
        trx,
        account,
        ref,
        payoutId,
        paid,
        reason,
        this.fees.today(t.timezone),
      );
    });
  }

  async payoutResult(
    trx: TenantTrx,
    account: GatewayAccountRow,
    ref: string,
    payoutId: string | null,
    paid: boolean,
    reason: string | null,
    today: string,
  ) {
    const p = await trx
      .selectFrom('app.payout')
      .selectAll()
      .where('gateway_account_id', '=', account.id)
      .where((eb) =>
        payoutId
          ? eb.or([eb('gateway_ref', '=', ref), eb('id', '=', payoutId)])
          : eb('gateway_ref', '=', ref),
      )
      .forUpdate()
      .executeTakeFirst();
    if (!p || p.status !== 'processing') return false;
    await trx
      .updateTable('app.payout')
      .set(
        paid
          ? { status: 'paid', paid_at: new Date() }
          : { status: 'failed', failure_reason: reason ?? 'Failed at the gateway' },
      )
      .where('id', '=', p.id)
      .execute();
    if (!paid) {
      const entry = await trx
        .selectFrom('app.ledger_entry')
        .select('id')
        .where('idempotency_key', '=', `payout:${p.id}`)
        .executeTakeFirst();
      // The money never left: the reversal puts it back on the platform balance.
      if (entry)
        await this.ledger.reverse(trx, entry.id, {
          memo: `Payout failed: ${p.payee_name}`,
          occurredOn: today,
        });
    }
    // A salary payout may complete its payroll run (ADR 0013 §4).
    if (paid && p.payslip_id) {
      const runId = await runOfPayslip(trx, p.payslip_id);
      if (runId) await settlePayrollRun(trx, runId);
    }
    return true;
  }

  // ---------------------------------------------------------------- reconciliation (§7)

  /** Compares one account's settlement report for a day with our records. */
  async reconcile(tenantId: string, accountId: string, date: string, userId: string | null) {
    const result = await this.db.runAsSystem(tenantId, async (trx) => {
      const t = await this.tenant(trx, tenantId);
      const account = await this.fees.account(trx, accountId);
      const run = await trx
        .insertInto('app.reconciliation_run')
        .values({
          tenant_id: tenantId,
          account_id: account.id,
          on_date: date,
          started_at: new Date(),
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'account_id', 'on_date']).doUpdateSet({
            status: 'running',
            started_at: new Date(),
            finished_at: null,
            error: null,
          }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx.deleteFrom('app.reconciliation_item').where('run_id', '=', run.id).execute();
      let report: SettlementItem[];
      try {
        report = await this.fees.gateway(account).settlementReport(this.fees.creds(account), date);
      } catch (e) {
        await trx
          .updateTable('app.reconciliation_run')
          .set({
            status: 'failed',
            error: (e as Error).message.slice(0, 500),
            finished_at: new Date(),
          })
          .where('id', '=', run.id)
          .execute();
        return { runId: run.id, status: 'failed' as const };
      }
      const items: {
        outcome:
          'matched' | 'recovered' | 'missing_in_records' | 'missing_at_gateway' | 'amount_mismatch';
        kind: SettlementItem['kind'];
        gateway_ref: string | null;
        our_amount_minor: number | null;
        gateway_amount_minor: number | null;
        fee_minor: number;
        tax_minor: number;
        payment_id: string | null;
        note: string | null;
      }[] = [];
      const seen = new Set<string>();
      for (const it of report) {
        const base = {
          kind: it.kind,
          gateway_ref: it.ref,
          gateway_amount_minor: it.amountMinor,
          fee_minor: it.feeMinor,
          tax_minor: it.taxMinor,
        };
        if (it.kind === 'payment') {
          const canteen = await this.reconcileCanteen(trx, t, account, it, date, userId);
          if (canteen) {
            if (canteen.topupId) seen.add(`topup:${canteen.topupId}`);
            items.push({
              ...base,
              outcome: canteen.outcome,
              our_amount_minor: canteen.ourAmountMinor,
              payment_id: null,
              note: canteen.note,
            });
            continue;
          }
          let p = await trx
            .selectFrom('app.fee_payment')
            .selectAll()
            .where('gateway_account_id', '=', account.id)
            .where('gateway_ref', '=', it.ref)
            .executeTakeFirst();
          let outcome: (typeof items)[number]['outcome'] = 'matched';
          if (!p) {
            const checkoutId = it.notes.checkout_id;
            const checkout = checkoutId
              ? await trx
                  .selectFrom('app.fee_checkout')
                  .selectAll()
                  .where('id', '=', checkoutId)
                  .where('account_id', '=', account.id)
                  .executeTakeFirst()
              : undefined;
            if (!checkout) {
              items.push({
                ...base,
                outcome: 'missing_in_records',
                our_amount_minor: null,
                payment_id: null,
                note: null,
              });
              continue;
            }
            // A lost webhook: record the payment now, exactly as the webhook would have.
            const res = await this.fees.recordPayment(trx, {
              tenantId,
              tenantName: t.name,
              country: t.country,
              studentId: checkout.student_id!,
              amountMinor: it.amountMinor,
              currency: checkout.currency,
              mode: account.mode === 'platform' ? 'platform' : 'bypass',
              method: 'online',
              source: 'reconciliation',
              account,
              gatewayRef: it.ref,
              checkoutId: checkout.id,
              invoiceIds: checkout.invoice_ids,
              paidOn: date,
              idempotencyKey: `gw:${account.id}:${it.ref}`,
              platformFeeMinor: account.mode === 'platform' ? it.feeMinor : 0,
            });
            await trx
              .updateTable('app.fee_checkout')
              .set({ status: 'paid', payment_id: res.payment.id, gateway_ref: it.ref })
              .where('id', '=', checkout.id)
              .execute();
            p = res.payment;
            outcome = 'recovered';
          } else if (n(p.amount_minor) !== it.amountMinor) outcome = 'amount_mismatch';
          seen.add(`payment:${p.id}`);
          if (outcome !== 'amount_mismatch' && account.mode === 'own')
            await this.postSettlement(
              trx,
              t,
              account,
              { ...p, sourceType: 'fee_payment' },
              it,
              date,
              userId,
            );
          items.push({
            ...base,
            outcome,
            our_amount_minor: n(p.amount_minor),
            payment_id: p.id,
            note: null,
          });
        } else if (it.kind === 'refund') {
          const r = await trx
            .selectFrom('app.fee_refund as r')
            .innerJoin('app.fee_payment as p', 'p.id', 'r.payment_id')
            .select(['r.id', 'r.amount_minor', 'r.payment_id'])
            .where('p.gateway_account_id', '=', account.id)
            .where('r.gateway_ref', '=', it.ref)
            .executeTakeFirst();
          if (r) seen.add(`refund:${r.id}`);
          items.push({
            ...base,
            outcome: !r
              ? 'missing_in_records'
              : n(r.amount_minor) === it.amountMinor
                ? 'matched'
                : 'amount_mismatch',
            our_amount_minor: r ? n(r.amount_minor) : null,
            payment_id: r?.payment_id ?? null,
            note: null,
          });
        } else if (it.kind === 'payout') {
          const p = await trx
            .selectFrom('app.payout')
            .select(['id', 'amount_minor'])
            .where('gateway_account_id', '=', account.id)
            .where('gateway_ref', '=', it.ref)
            .executeTakeFirst();
          if (p) seen.add(`payout:${p.id}`);
          items.push({
            ...base,
            outcome: !p
              ? 'missing_in_records'
              : n(p.amount_minor) === it.amountMinor
                ? 'matched'
                : 'amount_mismatch',
            our_amount_minor: p ? n(p.amount_minor) : null,
            payment_id: null,
            note: null,
          });
        }
      }
      // Ours, that day, that the gateway does not know about.
      const ours = await trx
        .selectFrom('app.fee_payment')
        .select(['id', 'gateway_ref', 'amount_minor'])
        .where('gateway_account_id', '=', account.id)
        .where('paid_on', '=', date)
        .execute();
      for (const p of ours)
        if (!seen.has(`payment:${p.id}`))
          items.push({
            outcome: 'missing_at_gateway',
            kind: 'payment',
            gateway_ref: p.gateway_ref,
            our_amount_minor: n(p.amount_minor),
            gateway_amount_minor: null,
            fee_minor: 0,
            tax_minor: 0,
            payment_id: p.id,
            note: null,
          });
      const topups = await trx
        .selectFrom('app.canteen_topup')
        .select(['id', 'gateway_ref', 'amount_minor', 'receipt_no'])
        .where('gateway_account_id', '=', account.id)
        .where(sql<boolean>`(created_at at time zone ${t.timezone})::date = ${date}::date`)
        .execute();
      for (const c of topups)
        if (!seen.has(`topup:${c.id}`))
          items.push({
            outcome: 'missing_at_gateway',
            kind: 'payment',
            gateway_ref: c.gateway_ref,
            our_amount_minor: n(c.amount_minor),
            gateway_amount_minor: null,
            fee_minor: 0,
            tax_minor: 0,
            payment_id: null,
            note: `Canteen top-up ${c.receipt_no}`,
          });
      const refunds = await trx
        .selectFrom('app.fee_refund as r')
        .innerJoin('app.fee_payment as p', 'p.id', 'r.payment_id')
        .select(['r.id', 'r.gateway_ref', 'r.amount_minor', 'r.payment_id', 'r.created_at'])
        .where('p.gateway_account_id', '=', account.id)
        .where('r.method', '=', 'gateway')
        .where('r.status', '!=', 'failed')
        .execute();
      for (const r of refunds)
        if (!seen.has(`refund:${r.id}`) && this.fees.dayOf(r.created_at, t.timezone) === date)
          items.push({
            outcome: 'missing_at_gateway',
            kind: 'refund',
            gateway_ref: r.gateway_ref,
            our_amount_minor: n(r.amount_minor),
            gateway_amount_minor: null,
            fee_minor: 0,
            tax_minor: 0,
            payment_id: r.payment_id,
            note: null,
          });
      if (items.length)
        await trx
          .insertInto('app.reconciliation_item')
          .values(items.map((i) => ({ ...i, tenant_id: tenantId, run_id: run.id })))
          .execute();
      const counts: Record<string, number> = {};
      for (const i of items) counts[i.outcome] = (counts[i.outcome] ?? 0) + 1;
      const status = items.every((i) => i.outcome === 'matched' || i.outcome === 'recovered')
        ? 'matched'
        : 'discrepancies';
      await trx
        .updateTable('app.reconciliation_run')
        .set({ status, counts: JSON.stringify(counts), finished_at: new Date() })
        .where('id', '=', run.id)
        .execute();
      return { runId: run.id, status, counts };
    });
    // After commit, so the sender sees the receipts queued for recovered payments.
    this.fees.kick(tenantId);
    return result;
  }

  /**
   * A gateway payment that belongs to a canteen top-up: matched, recovered (a lost
   * webhook, by its checkout) or mismatched. Undefined when it is not a canteen payment.
   */
  private async reconcileCanteen(
    trx: TenantTrx,
    t: TenantBasics,
    account: GatewayAccountRow,
    it: SettlementItem,
    date: string,
    userId: string | null,
  ) {
    let topup = await trx
      .selectFrom('app.canteen_topup')
      .select(['id', 'branch_id', 'receipt_no', 'currency', 'amount_minor'])
      .where('gateway_account_id', '=', account.id)
      .where('gateway_ref', '=', it.ref)
      .executeTakeFirst();
    let outcome: 'matched' | 'recovered' | 'amount_mismatch' = 'matched';
    if (!topup) {
      const checkoutId = it.notes.checkout_id;
      const checkout = checkoutId
        ? await trx
            .selectFrom('app.fee_checkout')
            .selectAll()
            .where('id', '=', checkoutId)
            .where('account_id', '=', account.id)
            .where('purpose', '=', 'canteen_topup')
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      if (!checkout) return undefined;
      const row = await this.canteen.gatewayTopup(trx, t, account, checkout, {
        amountMinor: it.amountMinor,
        ref: it.ref,
        source: 'reconciliation',
        paidOn: date,
      });
      topup = row;
      outcome = 'recovered';
    } else if (n(topup.amount_minor) !== it.amountMinor) outcome = 'amount_mismatch';
    if (outcome !== 'amount_mismatch' && account.mode === 'own')
      await this.postSettlement(
        trx,
        t,
        account,
        { ...topup, sourceType: 'canteen_topup' },
        it,
        date,
        userId,
      );
    return {
      outcome,
      topupId: topup.id,
      ourAmountMinor: n(topup.amount_minor),
      note: `Canteen top-up ${topup.receipt_no}`,
    };
  }

  /** Own-gateway settlement: the bank receives the payment less charges. */
  private async postSettlement(
    trx: TenantTrx,
    t: TenantBasics,
    account: GatewayAccountRow,
    p: {
      id: string;
      branch_id: string;
      receipt_no: string;
      currency: string;
      sourceType: 'fee_payment' | 'canteen_topup';
    },
    it: SettlementItem,
    date: string,
    userId: string | null,
  ) {
    const charges = it.feeMinor + it.taxMinor;
    await this.ledger.post(trx, {
      tenantId: t.tenantId,
      branchId: p.branch_id,
      kind: 'settlement',
      occurredOn: date,
      memo: `Gateway settlement for ${p.receipt_no}`,
      sourceType: p.sourceType,
      sourceId: p.id,
      mode: 'bypass',
      idempotencyKey: `settle:${p.id}`,
      currency: p.currency,
      userId,
      lines: [
        { account: ACCOUNTS.bank, amountMinor: it.amountMinor - charges },
        ...(charges ? [{ account: ACCOUNTS.gatewayCharges, amountMinor: charges }] : []),
        { account: ACCOUNTS.clearing(account.id, account.label), amountMinor: -it.amountMinor },
      ],
    });
  }

  /** The simulated gateway's webhook, signed and delivered like a real one (local and dev). */
  deliverSimulated(account: GatewayAccountRow, event: SimulatedEvent) {
    const raw = JSON.stringify(event);
    const secret = this.fees.creds(account).webhookSecret ?? '';
    return this.handleWebhook(account.tenant_id, account.id, Buffer.from(raw), {
      [SIMULATED_SIGNATURE_HEADER]: SimulatedFeeGateway.sign(secret, raw),
    });
  }

  /** Yesterday in the organisation's time zone: the day the nightly run checks. */
  yesterday(timezone: string) {
    return addDays(this.fees.today(timezone), -1);
  }
}
