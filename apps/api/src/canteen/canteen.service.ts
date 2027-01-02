import { Injectable } from '@nestjs/common';
import {
  controlRefusals,
  dietConflicts,
  localDate,
  offlineOutcome,
  saleTotals,
  type CanteenFoodType,
  type DietConflict,
} from '@edusaas/domain';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { AppError, conflict, forbidden, notFound } from '../common/errors';
import { requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { n } from '../fees/fees.service';
import { HrService } from '../hr/hr.service';
import { PeopleService } from '../people/people.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import { CanteenMoneyService, type Holder, type WalletRow } from './canteen-money.service';

export const C = {
  VIEW: 'canteen.view',
  ORDER: 'canteen.order',
  PAY: 'canteen.pay',
  SELL: 'canteen.sell',
  MANAGE: 'canteen.manage',
  COLLECT: 'canteen.collect',
  REFUND: 'canteen.refund',
  REPORTS: 'canteen.reports',
} as const;

export interface HolderInfo {
  kind: 'student' | 'staff';
  id: string;
  branchId: string;
  name: string;
  code: string | null;
  active: boolean;
  allergies: string[];
  diets: string[];
  target: Target;
  holder: Holder;
}

export interface SaleInput {
  branchId: string;
  counter: string;
  studentId?: string | null;
  staffId?: string | null;
  payMethod: 'wallet' | 'fee_account' | 'cash';
  lines: { itemId: string; quantity: number }[];
  idempotencyKey: string;
  overrideReason?: string | null;
  /** Offline sales carry when they happened; online sales happen now. */
  offline?: boolean;
  soldAt?: string | null;
  /** Set by pre-orders: the menu date, and no counter checks of availability. */
  saleDate?: string | null;
  preorder?: boolean;
}

export type SaleRow = {
  id: string;
  tenant_id: string;
  branch_id: string;
  counter: string;
  student_id: string | null;
  staff_id: string | null;
  wallet_id: string | null;
  pay_method: 'wallet' | 'fee_account' | 'cash';
  status: 'completed' | 'unpaid' | 'voided';
  total_minor: string;
  tax_minor: string;
  currency: string;
  sale_date: string;
  sold_at: Date;
  offline: boolean;
  override_reason: string | null;
  overridden: string[];
  fee_invoice_id: string | null;
  voided_at: Date | null;
  void_reason: string | null;
  settled_at: Date | null;
  by_user_id: string;
};

export const saleView = (s: SaleRow & { holder?: string | null }) => ({
  id: s.id,
  branchId: s.branch_id,
  counter: s.counter,
  studentId: s.student_id,
  staffId: s.staff_id,
  holder: s.holder ?? null,
  payMethod: s.pay_method,
  status: s.status,
  totalMinor: n(s.total_minor),
  taxMinor: n(s.tax_minor),
  currency: s.currency,
  saleDate: s.sale_date,
  soldAt: new Date(s.sold_at).toISOString(),
  offline: s.offline,
  overridden: s.overridden,
  feeInvoiceId: s.fee_invoice_id,
  voidedAt: s.voided_at?.toISOString() ?? null,
  settledAt: s.settled_at?.toISOString() ?? null,
});

/** The canteen's sale engine and shared lookups (ADR 0016 sections 2 and 3). */
@Injectable()
export class CanteenService {
  constructor(
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly hr: HrService,
    private readonly money: CanteenMoneyService,
  ) {}

  /**
   * A student or staff member, if the caller holds any of `permissions` over them.
   * Another tenant's id, or one the caller cannot reach, is a 404 or 403 as elsewhere.
   */
  async holder(
    ctx: RequestContext,
    trx: TenantTrx,
    ref: { studentId?: string | null; staffId?: string | null },
    permissions: readonly string[],
  ): Promise<HolderInfo> {
    let h: HolderInfo;
    if (ref.studentId) {
      const s = await trx
        .selectFrom('app.student')
        .select([
          'id',
          'branch_id',
          'group_id',
          'full_name',
          'admission_no',
          'status',
          'allergies',
          'diets',
        ])
        .where('id', '=', ref.studentId)
        .executeTakeFirst();
      if (!s) throw notFound('Student');
      const tree = await this.people.tree(ctx, trx);
      h = {
        kind: 'student',
        id: s.id,
        branchId: s.branch_id,
        name: s.full_name,
        code: s.admission_no,
        active: s.status === 'active',
        allergies: s.allergies,
        diets: s.diets,
        target: { ...tree.target(s.group_id), studentId: s.id },
        holder: { studentId: s.id },
      };
    } else if (ref.staffId) {
      const s = await this.hr.staffQuery(trx).where('st.id', '=', ref.staffId).executeTakeFirst();
      if (!s) throw notFound('Staff member');
      h = {
        kind: 'staff',
        id: s.id,
        branchId: s.branch_id,
        name: s.full_name,
        code: s.employee_no,
        active: s.status === 'active',
        allergies: [],
        diets: [],
        target: this.hr.target(s),
        holder: { staffId: s.id },
      };
    } else throw new AppError(400, 'validation_failed', 'Give a student or a staff member');
    if (!permissions.some((p) => this.authz.can(ctx, p, h.target)))
      throw forbidden(`You need ${permissions.join(' or ')} for this person`);
    return h;
  }

  /** Sales already recorded under this key: a replayed request returns the first answer. */
  private async replay(trx: TenantTrx, key: string) {
    return (await trx
      .selectFrom('app.canteen_sale')
      .selectAll()
      .where('idempotency_key', '=', key)
      .executeTakeFirst()) as SaleRow | undefined;
  }

  /**
   * Records one sale. Online: a diet clash needs an override reason, parents' controls
   * and the balance are enforced, and sold-out stock refuses. Offline (D15): the food
   * was already handed over, so nothing refuses; the wallet is charged while it stays
   * within the allowance below zero, past that the sale is recorded unpaid.
   */
  async sell(ctx: RequestContext, trx: TenantTrx, b: SaleInput) {
    const t = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    const prior = await this.replay(trx, b.idempotencyKey);
    if (prior) return { sale: saleView(prior), replayed: true, balanceMinor: null, conflicts: [] };

    const offline = !!b.offline;
    const soldAt = offline && b.soldAt ? new Date(b.soldAt) : new Date();
    if (offline && soldAt.getTime() > Date.now() + 5 * 60_000)
      throw new AppError(400, 'validation_failed', 'An offline sale cannot be in the future');
    const saleDate = b.saleDate ?? localDate(soldAt, t.timezone);

    const ids = [...new Set(b.lines.map((l) => l.itemId))];
    const items = await trx
      .selectFrom('app.canteen_item')
      .selectAll()
      .where('id', 'in', ids)
      .where('branch_id', '=', b.branchId)
      .execute();
    const byId = new Map(items.map((i) => [i.id, i]));
    for (const l of b.lines) {
      const i = byId.get(l.itemId);
      if (!i) throw notFound('Item');
      if (!offline && !b.preorder && (i.archived_at || !i.available))
        throw conflict('item_unavailable', `${i.name} is not available`);
    }
    const lines = b.lines.map((l) => {
      const i = byId.get(l.itemId)!;
      return { l, i, price: BigInt(i.price_minor) };
    });
    const totals = saleTotals(
      lines.map((x) => ({
        quantity: x.l.quantity,
        unitPriceMinor: x.price,
        taxRateBp: x.i.tax_rate_bp,
      })),
    );
    const total = Number(totals.totalMinor);
    const tax = Number(totals.taxMinor);

    const holder =
      b.studentId || b.staffId
        ? await this.holder(ctx, trx, b, b.preorder ? [C.ORDER, C.SELL] : [C.SELL])
        : null;
    if (holder && !holder.active && !offline)
      throw conflict('holder_inactive', `${holder.name} has left`);

    // Allergies and diet (ADR 0016 section 2): refused unless overridden, and audited.
    const conflicts: (DietConflict & { itemId: string; item: string })[] = [];
    if (holder)
      for (const x of lines)
        for (const c of dietConflicts(
          { foodType: x.i.food_type as CanteenFoodType, contains: x.i.contains },
          holder,
        ))
          conflicts.push({ ...c, itemId: x.i.id, item: x.i.name });
    let overrideReason = b.overrideReason ?? null;
    if (conflicts.length && !overrideReason) {
      if (offline) overrideReason = 'Sold while the counter was offline';
      else
        throw new AppError(409, 'diet_conflict', 'This food clashes with allergies or diet', {
          conflicts,
        });
    }
    if (conflicts.length && b.preorder && !this.authz.can(ctx, C.SELL, holder!.target))
      throw new AppError(409, 'diet_conflict', 'This food clashes with allergies or diet', {
        conflicts,
      });
    const overridden = [...new Set(conflicts.map((c) => c.code))];
    if (!overridden.length) overrideReason = null;

    const settings = await this.money.settings(trx, t.currency);
    let wallet: WalletRow | null = null;
    let status: 'completed' | 'unpaid' = 'completed';
    if (b.payMethod === 'wallet') {
      if (!holder) throw conflict('no_holder', 'A wallet sale needs a student or staff member');
      wallet = (await this.money.wallet(trx, holder.holder, true)) ?? null;
      if (!wallet) {
        if (!offline) throw conflict('no_wallet', `${holder.name} has no canteen wallet yet`);
        wallet = await this.money.ensureWallet(
          trx,
          t.tenantId,
          holder.holder,
          holder.branchId,
          t.currency,
        );
      }
      if (!offline) {
        const spent = await this.spentOn(trx, wallet.id, saleDate);
        const refusals = controlRefusals(
          {
            dailyLimitMinor:
              wallet.daily_limit_minor === null ? null : BigInt(wallet.daily_limit_minor),
            blockedCategories: wallet.blocked_categories,
            blockedItemIds: wallet.blocked_item_ids,
          },
          lines.map((x) => ({ itemId: x.i.id, category: x.i.category })),
          BigInt(spent),
          totals.totalMinor,
        );
        if (refusals.length)
          throw new AppError(409, 'wallet_control', 'A limit set on this wallet refuses the sale', {
            refusals: refusals.map((r) =>
              r.kind === 'daily_limit'
                ? {
                    kind: r.kind,
                    limitMinor: Number(r.limitMinor),
                    spentMinor: Number(r.spentMinor),
                  }
                : r,
            ),
          });
      } else if (
        offlineOutcome(
          BigInt(wallet.balance_minor),
          totals.totalMinor,
          BigInt(settings.offlineAllowanceMinor),
        ) === 'unpaid'
      )
        status = 'unpaid';
    } else if (b.payMethod === 'fee_account') {
      if (settings.paymentMode !== 'postpaid')
        throw conflict('prepaid_only', 'This canteen is prepaid: pay from the wallet or in cash');
      if (holder?.kind !== 'student')
        throw conflict('student_only', 'Only a student can buy on the fee account');
    }

    const sale = (await trx
      .insertInto('app.canteen_sale')
      .values({
        tenant_id: t.tenantId,
        branch_id: b.branchId,
        counter: b.counter,
        student_id: holder?.kind === 'student' ? holder.id : null,
        staff_id: holder?.kind === 'staff' ? holder.id : null,
        wallet_id: wallet?.id ?? null,
        pay_method: b.payMethod,
        status,
        total_minor: total,
        tax_minor: tax,
        currency: t.currency,
        sale_date: saleDate,
        sold_at: soldAt,
        offline,
        idempotency_key: b.idempotencyKey,
        override_reason: overrideReason,
        overridden,
        by_user_id: userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as SaleRow;
    await trx
      .insertInto('app.canteen_sale_line')
      .values(
        lines.map((x, k) => ({
          tenant_id: t.tenantId,
          sale_id: sale.id,
          item_id: x.i.id,
          name: x.i.name,
          quantity: x.l.quantity,
          unit_price_minor: x.i.price_minor,
          tax_rate_bp: x.i.tax_rate_bp,
          amount_minor: Number(totals.lines[k]!.amountMinor),
          tax_minor: Number(totals.lines[k]!.taxMinor),
        })),
      )
      .execute();

    let balance: number | null = null;
    if (wallet && status === 'completed')
      balance = await this.money.entry(trx, {
        tenantId: t.tenantId,
        walletId: wallet.id,
        kind: 'sale',
        amountMinor: -total,
        offline,
        saleId: sale.id,
        userId,
      });
    await this.issueStock(trx, t.tenantId, sale.id, lines, offline, userId);
    await this.money.postSale(trx, {
      tenantId: t.tenantId,
      branchId: b.branchId,
      saleId: sale.id,
      currency: t.currency,
      totalMinor: total,
      taxMinor: tax,
      payMethod: b.payMethod,
      status,
      occurredOn: saleDate,
      userId,
    });
    if (overridden.length)
      await this.audit.record(
        trx,
        ctx,
        'canteen.diet_override',
        { type: 'canteen_sale', id: sale.id },
        {
          studentId: sale.student_id,
          overridden,
          reason: overrideReason,
          items: conflicts.map((c) => c.item),
          offline,
        },
      );
    await this.money.afterSale(trx, t, settings, {
      saleId: sale.id,
      wallet,
      studentId: sale.student_id,
      totalMinor: total,
      currency: t.currency,
      balanceMinor: balance,
      items: lines.map((x) => `${x.l.quantity} x ${x.i.name}`).join(', '),
      time: soldAt.toLocaleTimeString('en-GB', {
        timeZone: t.timezone,
        hour: '2-digit',
        minute: '2-digit',
      }),
      today: localDate(new Date(), t.timezone),
    });
    return { sale: saleView(sale), replayed: false, balanceMinor: balance, conflicts };
  }

  /** What the wallet spent on a day (sales less their reversals), for the daily limit. */
  async spentOn(trx: TenantTrx, walletId: string, day: string) {
    const r = await trx
      .selectFrom('app.canteen_sale')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<string>('total_minor'), eb.val('0')).as('s'))
      .where('wallet_id', '=', walletId)
      .where('sale_date', '=', day)
      .where('status', '<>', 'voided')
      .executeTakeFirstOrThrow();
    return n(r.s);
  }

  /**
   * Packaged items take stock off the shelf (D16). Online, sold-out refuses; offline the
   * item was handed over, so only what the system still shows on hand is issued.
   */
  private async issueStock(
    trx: TenantTrx,
    tenantId: string,
    saleId: string,
    lines: { l: { quantity: number }; i: { inventory_item_id: string | null; name: string } }[],
    offline: boolean,
    userId: string,
  ) {
    const want = new Map<string, { q: number; name: string }>();
    for (const x of lines)
      if (x.i.inventory_item_id) {
        const w = want.get(x.i.inventory_item_id) ?? { q: 0, name: x.i.name };
        w.q += x.l.quantity;
        want.set(x.i.inventory_item_id, w);
      }
    if (!want.size) return;
    const stock = await trx
      .selectFrom('app.inventory_item')
      .select(['id', 'on_hand'])
      .where('id', 'in', [...want.keys()])
      .forUpdate()
      .execute();
    for (const s of stock) {
      const w = want.get(s.id)!;
      const onHand = Math.floor(Number(s.on_hand));
      if (!offline && onHand < w.q)
        throw conflict('sold_out', `${w.name}: only ${Math.max(0, onHand)} left`);
      const q = Math.min(w.q, onHand);
      if (q <= 0) continue;
      await trx
        .insertInto('app.inventory_movement')
        .values({
          tenant_id: tenantId,
          item_id: s.id,
          kind: 'issue',
          quantity: -q,
          issued_to: 'Canteen sale',
          note: `canteen_sale:${saleId}`,
          by_user_id: userId,
        })
        .execute();
    }
  }
}
