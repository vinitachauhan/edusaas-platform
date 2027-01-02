import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { defaultOfflineAllowanceMinor, isLowBalance } from '@edusaas/domain';
import type { CanteenTopupMethod } from '@edusaas/db';
import { AppError, conflict, notFound } from '../common/errors';
import { formatMoney, FeesService, type GatewayAccountRow, n } from '../fees/fees.service';
import { ACCOUNTS, type AccountRef, LedgerService } from '../fees/ledger.service';
import { NotificationsService } from '../notifications/notifications.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export interface CanteenSettings {
  paymentMode: 'prepaid' | 'postpaid';
  offlineAllowanceMinor: number;
  lowBalanceMinor: number;
  uncollected: 'charge' | 'refund';
  purchaseAlerts: boolean;
}

export interface WalletRow {
  id: string;
  tenant_id: string;
  branch_id: string;
  student_id: string | null;
  staff_id: string | null;
  currency: string;
  balance_minor: string;
  daily_limit_minor: string | null;
  blocked_categories: string[];
  blocked_item_ids: string[];
  card_uid: string | null;
  low_alerted_on: string | null;
}

export type Holder = { studentId: string; staffId?: null } | { staffId: string; studentId?: null };

export interface TopupInput {
  tenantId: string;
  tenantName: string;
  country: string;
  wallet: WalletRow;
  amountMinor: number;
  method: CanteenTopupMethod | 'online';
  source: 'manual' | 'webhook' | 'reconciliation';
  account?: GatewayAccountRow | null;
  gatewayRef?: string | null;
  checkoutId?: string | null;
  paidOn: string;
  reference?: string | null;
  idempotencyKey: string;
  userId?: string | null;
}

export interface SalePosting {
  tenantId: string;
  branchId: string;
  saleId: string;
  currency: string;
  totalMinor: number;
  taxMinor: number;
  payMethod: 'wallet' | 'fee_account' | 'cash';
  status: 'completed' | 'unpaid';
  occurredOn: string;
  userId: string | null;
}

const saleKey = (saleId: string) => `canteen_sale:${saleId}`;

/**
 * Canteen money (ADR 0016 section 3). A wallet's balance moves only by entries (the
 * database trigger applies them and refuses an online debit below zero); every entry
 * that moves money is posted to the tenant ledger in the same transaction, so the
 * wallets, their entries and the "Canteen wallets" liability always agree (the
 * nightly balance check proves it). Used by the canteen controllers and by the fee
 * gateway flow for online top-ups.
 */
@Injectable()
export class CanteenMoneyService {
  constructor(
    private readonly ledger: LedgerService,
    private readonly fees: FeesService,
    private readonly notifications: NotificationsService,
  ) {}

  async settings(trx: TenantTrx, currency: string): Promise<CanteenSettings> {
    const s = await trx.selectFrom('app.canteen_setting').selectAll().executeTakeFirst();
    return {
      paymentMode: s?.payment_mode ?? 'prepaid',
      offlineAllowanceMinor: s
        ? n(s.offline_allowance_minor)
        : Number(defaultOfflineAllowanceMinor(currency)),
      lowBalanceMinor: s ? n(s.low_balance_minor) : 0,
      uncollected: s?.uncollected ?? 'charge',
      purchaseAlerts: s?.purchase_alerts ?? false,
    };
  }

  /** The holder's wallet, locked for this transaction, or undefined. */
  async wallet(trx: TenantTrx, holder: Holder, lock = false) {
    let q = trx.selectFrom('app.canteen_wallet').selectAll();
    q = holder.studentId
      ? q.where('student_id', '=', holder.studentId)
      : q.where('staff_id', '=', holder.staffId!);
    return (await (lock ? q.forUpdate() : q).executeTakeFirst()) as WalletRow | undefined;
  }

  async walletById(trx: TenantTrx, id: string, lock = false) {
    const q = trx.selectFrom('app.canteen_wallet').selectAll().where('id', '=', id);
    const w = (await (lock ? q.forUpdate() : q).executeTakeFirst()) as WalletRow | undefined;
    if (!w) throw notFound('Wallet');
    return w;
  }

  /** The holder's wallet, created on first use in the holder's branch. Locked. */
  async ensureWallet(
    trx: TenantTrx,
    tenantId: string,
    holder: Holder,
    branchId: string,
    currency: string,
  ) {
    await trx
      .insertInto('app.canteen_wallet')
      .values({
        tenant_id: tenantId,
        branch_id: branchId,
        student_id: holder.studentId ?? null,
        staff_id: holder.staffId ?? null,
        currency,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
    return (await this.wallet(trx, holder, true))!;
  }

  /** Inserts an entry; the trigger moves the balance. An online debit below zero is a 409. */
  async entry(
    trx: TenantTrx,
    e: {
      tenantId: string;
      walletId: string;
      kind: 'topup' | 'sale' | 'sale_reversal' | 'refund' | 'settle';
      amountMinor: number;
      offline?: boolean;
      saleId?: string | null;
      topupId?: string | null;
      refundId?: string | null;
      userId?: string | null;
    },
  ) {
    try {
      await trx
        .insertInto('app.canteen_wallet_entry')
        .values({
          tenant_id: e.tenantId,
          wallet_id: e.walletId,
          kind: e.kind,
          amount_minor: e.amountMinor,
          offline: e.offline ?? false,
          sale_id: e.saleId ?? null,
          topup_id: e.topupId ?? null,
          refund_id: e.refundId ?? null,
          by_user_id: e.userId ?? null,
        })
        .execute();
    } catch (err) {
      if ((err as { constraint?: string }).constraint === 'canteen_wallet_balance')
        throw new AppError(409, 'insufficient_balance', 'The wallet balance is too low');
      throw err;
    }
    const w = await trx
      .selectFrom('app.canteen_wallet')
      .select('balance_minor')
      .where('id', '=', e.walletId)
      .executeTakeFirstOrThrow();
    return n(w.balance_minor);
  }

  private moneyAccount(method: string, account?: GatewayAccountRow | null): AccountRef {
    if (account) return ACCOUNTS.clearing(account.id, account.label);
    return method === 'cash' ? ACCOUNTS.cash : ACCOUNTS.bank;
  }

  /**
   * Records a top-up once: by idempotency key, and by gateway reference. Returns the
   * existing top-up for a replay. Money in (cash, bank or gateway clearing), owed back
   * on the wallet until spent.
   */
  async topup(trx: TenantTrx, p: TopupInput) {
    const prior = await trx
      .selectFrom('app.canteen_topup')
      .selectAll()
      .where((eb) =>
        p.gatewayRef && p.account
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
    if (prior) return { topup: prior, created: false, balanceMinor: null as number | null };
    const receiptNo = await this.fees.nextReceipt(trx, p.tenantId, p.paidOn, p.country);
    const topup = await trx
      .insertInto('app.canteen_topup')
      .values({
        tenant_id: p.tenantId,
        wallet_id: p.wallet.id,
        branch_id: p.wallet.branch_id,
        amount_minor: p.amountMinor,
        currency: p.wallet.currency,
        method: p.method,
        source: p.source,
        gateway_account_id: p.account?.id ?? null,
        gateway_ref: p.source === 'manual' ? null : (p.gatewayRef ?? null),
        checkout_id: p.checkoutId ?? null,
        receipt_no: receiptNo,
        reference: p.reference ?? null,
        idempotency_key: p.idempotencyKey,
        received_by_user_id: p.userId ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const balance = await this.entry(trx, {
      tenantId: p.tenantId,
      walletId: p.wallet.id,
      kind: 'topup',
      amountMinor: p.amountMinor,
      topupId: topup.id,
      userId: p.userId,
    });
    await this.ledger.post(trx, {
      tenantId: p.tenantId,
      branchId: p.wallet.branch_id,
      kind: 'canteen_topup',
      occurredOn: p.paidOn,
      memo: `Canteen top-up ${receiptNo}`,
      sourceType: 'canteen_topup',
      sourceId: topup.id,
      mode: p.account ? 'bypass' : null,
      idempotencyKey: `canteen_topup:${topup.id}`,
      currency: p.wallet.currency,
      userId: p.userId ?? null,
      lines: [
        { account: this.moneyAccount(p.method, p.account), amountMinor: p.amountMinor },
        { account: ACCOUNTS.canteenWallets, amountMinor: -p.amountMinor },
      ],
    });
    // Back above the alert level: the next dip alerts again.
    await trx
      .updateTable('app.canteen_wallet')
      .set({ low_alerted_on: null })
      .where('id', '=', p.wallet.id)
      .execute();
    if (p.wallet.student_id)
      await this.notifications.queueForGuardians(trx, p.tenantId, [
        {
          studentId: p.wallet.student_id,
          kind: 'canteen_topup',
          params: {
            organisation: p.tenantName,
            amount: formatMoney(p.amountMinor, p.wallet.currency),
            receipt: receiptNo,
            balance: formatMoney(balance, p.wallet.currency),
          },
          dedupeKey: `canteen_topup:${topup.id}`,
          channels: ['in_app', 'push'],
        },
      ]);
    return { topup, created: true, balanceMinor: balance };
  }

  /**
   * A successful gateway payment for a canteen checkout (webhook or reconciliation):
   * the top-up, exactly once, and the checkout marked paid.
   */
  async gatewayTopup(
    trx: TenantTrx,
    t: { tenantId: string; name: string; country: string },
    account: GatewayAccountRow,
    checkout: {
      id: string;
      canteen_wallet_id: string | null;
      amount_minor: string;
      currency: string;
    },
    e: { amountMinor: number; ref: string; source: 'webhook' | 'reconciliation'; paidOn: string },
  ) {
    if (!checkout.canteen_wallet_id) throw new Error('The checkout has no canteen wallet');
    const wallet = await this.walletById(trx, checkout.canteen_wallet_id, true);
    if (wallet.currency !== checkout.currency)
      throw new Error('Currency does not match the wallet');
    const r = await this.topup(trx, {
      tenantId: t.tenantId,
      tenantName: t.name,
      country: t.country,
      wallet,
      amountMinor: e.amountMinor || n(checkout.amount_minor),
      method: 'online',
      source: e.source,
      account,
      gatewayRef: e.ref,
      checkoutId: checkout.id,
      paidOn: e.paidOn,
      idempotencyKey: `gw:${account.id}:${e.ref}`,
    });
    await trx
      .updateTable('app.fee_checkout')
      .set({ status: 'paid', canteen_topup_id: r.topup.id, gateway_ref: e.ref })
      .where('id', '=', checkout.id)
      .execute();
    return r.topup;
  }

  /** Posts a sale: wallet, cash or unpaid; a fee-account sale posts when it is billed. */
  async postSale(trx: TenantTrx, s: SalePosting) {
    if (s.payMethod === 'fee_account' && s.status === 'completed') return;
    const debit =
      s.status === 'unpaid'
        ? ACCOUNTS.canteenReceivable
        : s.payMethod === 'cash'
          ? ACCOUNTS.cash
          : ACCOUNTS.canteenWallets;
    await this.ledger.post(trx, {
      tenantId: s.tenantId,
      branchId: s.branchId,
      kind: 'canteen_sale',
      occurredOn: s.occurredOn,
      memo: 'Canteen sale',
      sourceType: 'canteen_sale',
      sourceId: s.saleId,
      idempotencyKey: saleKey(s.saleId),
      currency: s.currency,
      userId: s.userId,
      lines: [
        { account: debit, amountMinor: s.totalMinor },
        { account: ACCOUNTS.canteenRevenue, amountMinor: -(s.totalMinor - s.taxMinor) },
        ...(s.taxMinor ? [{ account: ACCOUNTS.canteenTax, amountMinor: -s.taxMinor }] : []),
      ],
    });
  }

  /**
   * Undoes a sale (void, pre-order cancelled or refunded uncollected): the ledger
   * reversal, the money back on the wallet, and the stock back on the shelf.
   */
  async reverseSale(
    trx: TenantTrx,
    sale: {
      id: string;
      tenant_id: string;
      wallet_id: string | null;
      pay_method: string;
      status: string;
      total_minor: string;
      settled_at: Date | null;
      fee_invoice_id: string | null;
      by_user_id: string;
    },
    r: { memo: string; occurredOn: string; userId: string | null },
  ) {
    if (sale.status === 'voided') throw conflict('already_voided', 'This sale is already voided');
    if (sale.fee_invoice_id)
      throw conflict('billed', 'This sale is on a fee invoice; cancel or concede it in fees');
    if (sale.settled_at)
      throw conflict('settled', 'This sale was settled at the office; refund the wallet instead');
    const entry = await trx
      .selectFrom('app.ledger_entry')
      .select('id')
      .where('idempotency_key', '=', saleKey(sale.id))
      .executeTakeFirst();
    if (entry) await this.ledger.reverse(trx, entry.id, r);
    const paidFromWallet =
      sale.pay_method === 'wallet' && sale.status === 'completed' && sale.wallet_id;
    let balance: number | null = null;
    if (paidFromWallet)
      balance = await this.entry(trx, {
        tenantId: sale.tenant_id,
        walletId: sale.wallet_id!,
        kind: 'sale_reversal',
        amountMinor: n(sale.total_minor),
        saleId: sale.id,
        userId: r.userId,
      });
    // What the sale took off the shelf (D16: packaged items only) goes back.
    const issued = await trx
      .selectFrom('app.inventory_movement')
      .select(['item_id', (eb) => eb.fn.sum<string>('quantity').as('q')])
      .where('note', '=', `canteen_sale:${sale.id}`)
      .groupBy('item_id')
      .execute();
    for (const m of issued) {
      const q = -Number(m.q);
      if (q > 0)
        await trx
          .insertInto('app.inventory_movement')
          .values({
            tenant_id: sale.tenant_id,
            item_id: m.item_id,
            kind: 'return',
            quantity: q,
            issued_to: 'Canteen: sale voided',
            note: `canteen_void:${sale.id}`,
            by_user_id: r.userId ?? sale.by_user_id,
          })
          .execute();
    }
    await trx
      .updateTable('app.canteen_sale')
      .set({ status: 'voided', voided_at: new Date(), void_reason: r.memo.slice(0, 300) })
      .where('id', '=', sale.id)
      .execute();
    return { balanceMinor: balance };
  }

  /** An unpaid (offline, past the allowance) sale paid at the office, in cash or from the wallet. */
  async settle(
    trx: TenantTrx,
    sale: {
      id: string;
      tenant_id: string;
      branch_id: string;
      wallet_id: string | null;
      total_minor: string;
      currency: string;
    },
    method: 'cash' | 'wallet',
    occurredOn: string,
    userId: string,
  ) {
    const total = n(sale.total_minor);
    if (method === 'wallet') {
      if (!sale.wallet_id) throw conflict('no_wallet', 'This sale has no wallet');
      await this.walletById(trx, sale.wallet_id, true);
      await this.entry(trx, {
        tenantId: sale.tenant_id,
        walletId: sale.wallet_id,
        kind: 'settle',
        amountMinor: -total,
        saleId: sale.id,
        userId,
      });
    }
    await this.ledger.post(trx, {
      tenantId: sale.tenant_id,
      branchId: sale.branch_id,
      kind: 'canteen_settle',
      occurredOn,
      memo: 'Canteen unpaid sale settled',
      sourceType: 'canteen_sale',
      sourceId: sale.id,
      idempotencyKey: `canteen_settle:${sale.id}`,
      currency: sale.currency,
      userId,
      lines: [
        {
          account: method === 'cash' ? ACCOUNTS.cash : ACCOUNTS.canteenWallets,
          amountMinor: total,
        },
        { account: ACCOUNTS.canteenReceivable, amountMinor: -total },
      ],
    });
    await trx
      .updateTable('app.canteen_sale')
      .set({ status: 'completed', settled_at: new Date() })
      .where('id', '=', sale.id)
      .execute();
  }

  /** Pays back part or all of a wallet's balance (a student leaving, a mistake). */
  async refund(
    trx: TenantTrx,
    p: {
      tenantId: string;
      wallet: WalletRow;
      amountMinor: number;
      method: 'cash' | 'bank_transfer';
      reference: string | null;
      reason: string;
      occurredOn: string;
      userId: string;
    },
  ) {
    if (p.amountMinor > n(p.wallet.balance_minor))
      throw conflict('more_than_balance', 'The refund is more than the wallet balance');
    const refund = await trx
      .insertInto('app.canteen_refund')
      .values({
        tenant_id: p.tenantId,
        wallet_id: p.wallet.id,
        amount_minor: p.amountMinor,
        currency: p.wallet.currency,
        method: p.method,
        reference: p.reference,
        reason: p.reason,
        by_user_id: p.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const balance = await this.entry(trx, {
      tenantId: p.tenantId,
      walletId: p.wallet.id,
      kind: 'refund',
      amountMinor: -p.amountMinor,
      refundId: refund.id,
      userId: p.userId,
    });
    await this.ledger.post(trx, {
      tenantId: p.tenantId,
      branchId: p.wallet.branch_id,
      kind: 'canteen_refund',
      occurredOn: p.occurredOn,
      memo: `Canteen wallet refund: ${p.reason}`,
      sourceType: 'canteen_refund',
      sourceId: refund.id,
      idempotencyKey: `canteen_refund:${refund.id}`,
      currency: p.wallet.currency,
      userId: p.userId,
      lines: [
        { account: ACCOUNTS.canteenWallets, amountMinor: p.amountMinor },
        { account: this.moneyAccount(p.method), amountMinor: -p.amountMinor },
      ],
    });
    return { refund, balanceMinor: balance };
  }

  /** Queues the purchase alert and, once a day, the low-balance alert, for a student's guardians. */
  async afterSale(
    trx: TenantTrx,
    t: { tenantId: string; name: string; timezone: string },
    s: CanteenSettings,
    p: {
      saleId: string;
      wallet: WalletRow | null;
      studentId: string | null;
      totalMinor: number;
      currency: string;
      balanceMinor: number | null;
      items: string;
      time: string;
      today: string;
    },
  ) {
    if (!p.studentId) return;
    const money = (m: number) => formatMoney(m, p.currency);
    const items: Parameters<NotificationsService['queueForGuardians']>[2][number][] = [];
    if (s.purchaseAlerts)
      items.push({
        studentId: p.studentId,
        kind: 'canteen_purchase',
        params: {
          organisation: t.name,
          amount: money(p.totalMinor),
          items: p.items.slice(0, 120),
          time: p.time,
          balance: p.balanceMinor === null ? '-' : money(p.balanceMinor),
        },
        dedupeKey: `canteen_purchase:${p.saleId}`,
        channels: ['in_app', 'push'],
      });
    if (
      p.wallet &&
      p.balanceMinor !== null &&
      isLowBalance(BigInt(p.balanceMinor), BigInt(s.lowBalanceMinor)) &&
      p.wallet.low_alerted_on !== p.today
    ) {
      await trx
        .updateTable('app.canteen_wallet')
        .set({ low_alerted_on: p.today })
        .where('id', '=', p.wallet.id)
        .execute();
      items.push({
        studentId: p.studentId,
        kind: 'canteen_low_balance',
        params: { organisation: t.name, balance: money(p.balanceMinor) },
        dedupeKey: `canteen_low:${p.wallet.id}:${p.today}`,
        channels: ['in_app', 'push', 'sms'],
      });
    }
    if (items.length) await this.notifications.queueForGuardians(trx, t.tenantId, items);
  }

  /**
   * The nightly proof (ADR 0016 section 3): per currency, the sum of wallet balances,
   * the sum of their entries and the ledger's "Canteen wallets" liability must agree.
   */
  async balanceCheck(trx: TenantTrx, tenantId: string, on: string) {
    const { rows } = await sql<{
      currency: string;
      wallets: string | null;
      entries: string | null;
      ledger: string | null;
    }>`
      with cur as (
        select currency from app.canteen_wallet
        union select p.currency from app.ledger_posting p
          join app.ledger_account a on a.id = p.account_id where a.key = 'canteen_wallets'
      )
      select cur.currency,
        (select sum(balance_minor) from app.canteen_wallet w where w.currency = cur.currency) as wallets,
        (select sum(e.amount_minor) from app.canteen_wallet_entry e
           join app.canteen_wallet w on w.id = e.wallet_id where w.currency = cur.currency) as entries,
        (select -sum(p.amount_minor) from app.ledger_posting p
           join app.ledger_account a on a.id = p.account_id
          where a.key = 'canteen_wallets' and p.currency = cur.currency) as ledger
      from cur`.execute(trx);
    const out = [];
    for (const r of rows) {
      const v = { wallets: n(r.wallets), entries: n(r.entries), ledger: n(r.ledger) };
      await trx
        .insertInto('app.canteen_balance_check')
        .values({
          tenant_id: tenantId,
          checked_on: on,
          currency: r.currency,
          wallets_minor: v.wallets,
          entries_minor: v.entries,
          ledger_minor: v.ledger,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'checked_on', 'currency']).doUpdateSet({
            wallets_minor: v.wallets,
            entries_minor: v.entries,
            ledger_minor: v.ledger,
          }),
        )
        .execute();
      out.push({
        currency: r.currency,
        walletsMinor: v.wallets,
        entriesMinor: v.entries,
        ledgerMinor: v.ledger,
        balanced: v.wallets === v.entries && v.entries === v.ledger,
      });
    }
    return out;
  }
}
