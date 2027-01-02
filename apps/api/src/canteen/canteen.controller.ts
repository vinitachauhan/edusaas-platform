import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import {
  CANTEEN_CONTAINS,
  CANTEEN_FOOD_TYPES,
  CANTEEN_SLOTS,
  addDays,
  localDate,
} from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { FeesService, n } from '../fees/fees.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { CanteenMoneyService } from './canteen-money.service';
import { C, type SaleRow } from './canteen.service';

const minor = z.number().int().min(0).max(1_000_000_000);

const itemBody = z.object({
  name: text(120),
  category: text(60),
  priceMinor: minor,
  foodType: z.enum(CANTEEN_FOOD_TYPES),
  contains: z.array(z.enum(CANTEEN_CONTAINS)).max(CANTEEN_CONTAINS.length).default([]),
  taxRateBp: z.number().int().min(0).max(10000).default(0),
  inventoryItemId: uuid.nullish(),
  available: z.boolean().default(true),
});

type ItemRow = {
  id: string;
  branch_id: string;
  name: string;
  category: string;
  price_minor: string;
  food_type: string;
  contains: string[];
  tax_rate_bp: number;
  inventory_item_id: string | null;
  available: boolean;
  archived_at: Date | null;
};

export const itemView = (i: ItemRow & { on_hand?: string | null }) => ({
  id: i.id,
  branchId: i.branch_id,
  name: i.name,
  category: i.category,
  priceMinor: n(i.price_minor),
  foodType: i.food_type,
  contains: i.contains,
  taxRateBp: i.tax_rate_bp,
  inventoryItemId: i.inventory_item_id,
  onHand: i.on_hand === undefined || i.on_hand === null ? null : Math.floor(Number(i.on_hand)),
  available: i.available && !i.archived_at,
  archived: !!i.archived_at,
});

/** Canteen setup and the office's views (ADR 0016 sections 1, 5 and 6). */
@Controller('v1/canteen')
export class CanteenController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly money: CanteenMoneyService,
    private readonly fees: FeesService,
  ) {}

  // ---------------------------------------------------------------- settings

  @Get('settings')
  @RequirePermission(C.VIEW)
  async getSettings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, (trx) => this.money.settings(trx, requireTenant(ctx).currency));
  }

  @Put('settings')
  @RequirePermission(C.MANAGE)
  async putSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        paymentMode: z.enum(['prepaid', 'postpaid']),
        offlineAllowanceMinor: minor,
        lowBalanceMinor: minor,
        uncollected: z.enum(['charge', 'refund']),
        purchaseAlerts: z.boolean(),
      }),
      body,
    );
    this.authz.authorize(ctx, C.MANAGE, {});
    return this.db.run(ctx, async (trx) => {
      const values = {
        payment_mode: b.paymentMode,
        offline_allowance_minor: b.offlineAllowanceMinor,
        low_balance_minor: b.lowBalanceMinor,
        uncollected: b.uncollected,
        purchase_alerts: b.purchaseAlerts,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.canteen_setting')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(trx, ctx, 'canteen.settings_changed', null, b);
      return this.money.settings(trx, requireTenant(ctx).currency);
    });
  }

  // ---------------------------------------------------------------- items

  @Get('items')
  @RequirePermission(C.VIEW)
  async items(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({ branchId: uuid.optional(), archived: z.enum(['true', 'false']).optional() }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.canteen_item as i')
        .leftJoin('app.inventory_item as s', 's.id', 'i.inventory_item_id')
        .selectAll('i')
        .select('s.on_hand')
        .orderBy('i.category')
        .orderBy('i.name');
      if (f.branchId) query = query.where('i.branch_id', '=', f.branchId);
      if (f.archived !== 'true') query = query.where('i.archived_at', 'is', null);
      const rows = await query.execute();
      return { items: rows.map(itemView) };
    });
  }

  @Post('items')
  @RequirePermission(C.MANAGE)
  async addItem(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(itemBody.safeExtend({ branchId: uuid }), body);
    this.authz.authorize(ctx, C.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.checkStockItem(trx, b.inventoryItemId, b.branchId);
      const i = await trx
        .insertInto('app.canteen_item')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          ...itemValues(b),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('item_exists', 'An item with this name already exists in the branch'));
      await this.audit.record(
        trx,
        ctx,
        'canteen.item_added',
        { type: 'canteen_item', id: i.id },
        { name: b.name, priceMinor: b.priceMinor },
      );
      return { item: itemView(i) };
    });
  }

  @Put('items/:itemId')
  @RequirePermission(C.MANAGE)
  async updateItem(@Param('itemId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const itemId = parse(uuid, id);
    const b = parse(itemBody.safeExtend({ archived: z.boolean().default(false) }), body);
    return this.db.run(ctx, async (trx) => {
      const cur = await this.item(ctx, trx, itemId);
      await this.checkStockItem(trx, b.inventoryItemId, cur.branch_id);
      const i = await trx
        .updateTable('app.canteen_item')
        .set({
          ...itemValues(b),
          archived_at: b.archived ? (cur.archived_at ?? new Date()) : null,
        })
        .where('id', '=', itemId)
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('item_exists', 'An item with this name already exists in the branch'));
      await this.audit.record(
        trx,
        ctx,
        'canteen.item_updated',
        { type: 'canteen_item', id: itemId },
        {
          name: b.name,
          priceMinor: b.priceMinor,
          archived: b.archived,
          ...(n(cur.price_minor) !== b.priceMinor ? { oldPriceMinor: n(cur.price_minor) } : {}),
        },
      );
      return { item: itemView(i) };
    });
  }

  // ---------------------------------------------------------------- menus

  @Get('menus')
  @RequirePermission(C.VIEW)
  async menus(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const today = localDate(new Date(), t.timezone);
    const f = parse(
      z.object({
        branchId: uuid.optional(),
        from: isoDate.default(today),
        to: isoDate.optional(),
      }),
      q,
    );
    const to = f.to ?? addDays(f.from, 6);
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.canteen_menu')
        .selectAll()
        .where('menu_date', '>=', f.from)
        .where('menu_date', '<=', to)
        .orderBy('menu_date')
        .orderBy('slot');
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      const menus = await query.execute();
      const entries = menus.length
        ? await trx
            .selectFrom('app.canteen_menu_item as mi')
            .innerJoin('app.canteen_item as i', 'i.id', 'mi.item_id')
            .select([
              'mi.menu_id',
              'mi.max_preorders',
              'i.id',
              'i.branch_id',
              'i.name',
              'i.category',
              'i.price_minor',
              'i.food_type',
              'i.contains',
              'i.tax_rate_bp',
              'i.inventory_item_id',
              'i.available',
              'i.archived_at',
              (eb) =>
                eb
                  .selectFrom('app.canteen_sale_line as l')
                  .innerJoin('app.canteen_preorder as p', 'p.sale_id', 'l.sale_id')
                  .select((e2) =>
                    e2.fn.coalesce(e2.fn.sum<string>('l.quantity'), e2.val('0')).as('q'),
                  )
                  .whereRef('p.menu_id', '=', 'mi.menu_id')
                  .whereRef('l.item_id', '=', 'mi.item_id')
                  .where('p.status', 'in', ['placed', 'collected'])
                  .as('ordered'),
            ])
            .where(
              'mi.menu_id',
              'in',
              menus.map((m) => m.id),
            )
            .orderBy('i.category')
            .orderBy('i.name')
            .execute()
        : [];
      const now = new Date();
      return {
        today,
        menus: menus.map((m) => ({
          id: m.id,
          branchId: m.branch_id,
          date: m.menu_date,
          slot: m.slot,
          preorderCutoffAt: m.preorder_cutoff_at?.toISOString() ?? null,
          preorderOpen: !m.closed_at && !!m.preorder_cutoff_at && now < m.preorder_cutoff_at,
          closedAt: m.closed_at?.toISOString() ?? null,
          note: m.note,
          items: entries
            .filter((e) => e.menu_id === m.id)
            .map((e) => ({
              ...itemView(e),
              maxPreorders: e.max_preorders,
              ordered: Number(e.ordered ?? 0),
            })),
        })),
      };
    });
  }

  /** Sets the menu for a branch, date and slot (creates it, or replaces its items). */
  @Put('menus')
  @RequirePermission(C.MANAGE)
  async putMenu(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        date: isoDate,
        slot: z.enum(CANTEEN_SLOTS),
        preorderCutoffAt: z.iso.datetime({ offset: true }).nullish(),
        note: optText(300),
        items: z
          .array(
            z.object({ itemId: uuid, maxPreorders: z.number().int().min(1).max(10000).nullish() }),
          )
          .max(200),
      }),
      body,
    );
    this.authz.authorize(ctx, C.MANAGE, { branchId: b.branchId });
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const items = b.items.length
        ? await trx
            .selectFrom('app.canteen_item')
            .select('id')
            .where(
              'id',
              'in',
              b.items.map((i) => i.itemId),
            )
            .where('branch_id', '=', b.branchId)
            .execute()
        : [];
      if (items.length !== new Set(b.items.map((i) => i.itemId)).size) throw notFound('Item');
      const values = {
        preorder_cutoff_at: b.preorderCutoffAt ? new Date(b.preorderCutoffAt) : null,
        note: b.note,
      };
      const m = await trx
        .insertInto('app.canteen_menu')
        .values({
          tenant_id: tenantId,
          branch_id: b.branchId,
          menu_date: b.date,
          slot: b.slot,
          ...values,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'branch_id', 'menu_date', 'slot']).doUpdateSet(values),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      if (m.closed_at) throw conflict('menu_closed', 'This menu is closed');
      const ordered = await trx
        .selectFrom('app.canteen_sale_line as l')
        .innerJoin('app.canteen_preorder as p', 'p.sale_id', 'l.sale_id')
        .select('l.item_id')
        .distinct()
        .where('p.menu_id', '=', m.id)
        .where('p.status', '=', 'placed')
        .execute();
      const keep = new Set(b.items.map((i) => i.itemId));
      const dropped = ordered.filter((o) => !keep.has(o.item_id));
      if (dropped.length)
        throw conflict('item_preordered', 'An item with pre-orders cannot be taken off the menu');
      await trx.deleteFrom('app.canteen_menu_item').where('menu_id', '=', m.id).execute();
      if (b.items.length)
        await trx
          .insertInto('app.canteen_menu_item')
          .values(
            b.items.map((i) => ({
              tenant_id: tenantId,
              menu_id: m.id,
              item_id: i.itemId,
              max_preorders: i.maxPreorders ?? null,
            })),
          )
          .execute();
      await this.audit.record(
        trx,
        ctx,
        'canteen.menu_set',
        { type: 'canteen_menu', id: m.id },
        { date: b.date, slot: b.slot, items: b.items.length },
      );
      return { menuId: m.id };
    });
  }

  /** What the kitchen must prepare for pre-orders, and who ordered what. */
  @Get('menus/:menuId/prep')
  @RequirePermission(C.SELL)
  async prep(@Param('menuId') id: string, @Ctx() ctx: RequestContext) {
    const menuId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const m = await this.menu(ctx, trx, menuId, [C.SELL, C.MANAGE]);
      const rows = await trx
        .selectFrom('app.canteen_preorder as p')
        .innerJoin('app.canteen_sale_line as l', 'l.sale_id', 'p.sale_id')
        .leftJoin('app.student as s', 's.id', 'p.student_id')
        .leftJoin('app.staff as st', 'st.id', 'p.staff_id')
        .select([
          'p.id',
          'p.status',
          'p.student_id',
          'p.staff_id',
          'l.item_id',
          'l.name',
          'l.quantity',
          (eb) => eb.fn.coalesce('s.full_name', 'st.full_name').as('holder'),
          (eb) => eb.fn.coalesce('s.admission_no', 'st.employee_no').as('code'),
        ])
        .where('p.menu_id', '=', m.id)
        .where('p.status', 'in', ['placed', 'collected'])
        .orderBy('holder')
        .execute();
      const totals = new Map<string, { itemId: string; name: string; quantity: number }>();
      for (const r of rows) {
        const x = totals.get(r.item_id) ?? { itemId: r.item_id, name: r.name, quantity: 0 };
        x.quantity += r.quantity;
        totals.set(r.item_id, x);
      }
      const orders = new Map<
        string,
        { id: string; status: string; holder: string; code: string | null; lines: string[] }
      >();
      for (const r of rows) {
        const o = orders.get(r.id) ?? {
          id: r.id,
          status: r.status,
          holder: r.holder ?? '',
          code: r.code,
          lines: [],
        };
        o.lines.push(`${r.quantity} x ${r.name}`);
        orders.set(r.id, o);
      }
      return {
        menu: {
          id: m.id,
          date: m.menu_date,
          slot: m.slot,
          closedAt: m.closed_at?.toISOString() ?? null,
        },
        totals: [...totals.values()].sort((a, b) => a.name.localeCompare(b.name)),
        orders: [...orders.values()],
      };
    });
  }

  /** Closes a menu: pre-orders nobody collected are charged or refunded (settings). */
  @Post('menus/:menuId/close')
  @RequirePermission(C.MANAGE)
  @HttpCode(200)
  async close(@Param('menuId') id: string, @Ctx() ctx: RequestContext) {
    const menuId = parse(uuid, id);
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const m = await this.menu(ctx, trx, menuId, [C.MANAGE]);
      if (m.closed_at) throw conflict('menu_closed', 'This menu is already closed');
      const r = await closeMenu(trx, this.money, m.id, {
        today: localDate(new Date(), t.timezone),
        userId: requireSession(ctx).userId,
        currency: t.currency,
      });
      await this.audit.record(
        trx,
        ctx,
        'canteen.menu_closed',
        { type: 'canteen_menu', id: m.id },
        r,
      );
      return r;
    });
  }

  // ---------------------------------------------------------------- postpaid billing

  /**
   * Postpaid (D14): sales on the fee account up to a date become one fee invoice per
   * student under the "Canteen" head. Running it again bills only what is new.
   */
  @Post('billing/run')
  @RequirePermission(C.COLLECT)
  @HttpCode(200)
  async bill(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const b = parse(
      z.object({ through: isoDate, branchId: uuid.optional(), dueOn: isoDate.optional() }),
      body,
    );
    if (!this.authz.can(ctx, C.COLLECT, b.branchId ? { branchId: b.branchId } : {}))
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      let q = trx
        .selectFrom('app.canteen_sale as s')
        .innerJoin('app.student as st', 'st.id', 's.student_id')
        .select(['s.id', 's.student_id', 's.total_minor', 'st.branch_id', 'st.full_name'])
        .where('s.pay_method', '=', 'fee_account')
        .where('s.status', '=', 'completed')
        .where('s.fee_invoice_id', 'is', null)
        .where('s.sale_date', '<=', b.through)
        .forUpdate('s');
      if (b.branchId) q = q.where('s.branch_id', '=', b.branchId);
      const rows = (await q.execute()).filter((r) =>
        this.authz.can(ctx, C.COLLECT, { branchId: r.branch_id }),
      );
      const byStudent = new Map<string, typeof rows>();
      for (const r of rows)
        byStudent.set(r.student_id!, [...(byStudent.get(r.student_id!) ?? []), r]);
      const invoices: {
        studentId: string;
        invoiceId: string;
        amountMinor: number;
        sales: number;
      }[] = [];
      for (const [studentId, sales] of byStudent) {
        const amount = sales.reduce((s, r) => s + n(r.total_minor), 0);
        if (amount <= 0) continue;
        const invoiceId = await this.fees.addModuleCharge(trx, ctx, 'Canteen', {
          studentId,
          branchId: sales[0]!.branch_id,
          title: `Canteen: ${sales.length} purchase(s) up to ${b.through}`,
          amountMinor: amount,
          dueOn: b.dueOn ?? localDate(new Date(), t.timezone),
        });
        await trx
          .updateTable('app.canteen_sale')
          .set({ fee_invoice_id: invoiceId })
          .where(
            'id',
            'in',
            sales.map((s) => s.id),
          )
          .execute();
        invoices.push({ studentId, invoiceId, amountMinor: amount, sales: sales.length });
      }
      await this.audit.record(trx, ctx, 'canteen.billed', null, {
        through: b.through,
        invoices: invoices.length,
        amountMinor: invoices.reduce((s, i) => s + i.amountMinor, 0),
      });
      this.fees.kick(t.tenantId);
      return { invoices };
    });
  }

  // ---------------------------------------------------------------- reports

  @Get('reports/summary')
  @RequirePermission(C.REPORTS)
  async summary(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const today = localDate(new Date(), t.timezone);
    const f = parse(
      z.object({
        from: isoDate.default(today),
        to: isoDate.default(today),
        branchId: uuid.optional(),
      }),
      q,
    );
    if (!this.authz.can(ctx, C.REPORTS, f.branchId ? { branchId: f.branchId } : {}))
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      const sales = await trx
        .selectFrom('app.canteen_sale')
        .select([
          'pay_method',
          'status',
          (eb) => eb.fn.countAll<string>().as('count'),
          (eb) => eb.fn.sum<string>('total_minor').as('total'),
          (eb) => eb.fn.sum<string>('tax_minor').as('tax'),
        ])
        .where('sale_date', '>=', f.from)
        .where('sale_date', '<=', f.to)
        .groupBy(['pay_method', 'status'])
        .$if(!!f.branchId, (qb) => qb.where('branch_id', '=', f.branchId!))
        .execute();
      const top = await trx
        .selectFrom('app.canteen_sale_line as l')
        .innerJoin('app.canteen_sale as s', 's.id', 'l.sale_id')
        .select([
          'l.item_id',
          'l.name',
          (eb) => eb.fn.sum<string>('l.quantity').as('quantity'),
          (eb) => eb.fn.sum<string>('l.amount_minor').as('amount'),
        ])
        .where('s.sale_date', '>=', f.from)
        .where('s.sale_date', '<=', f.to)
        .where('s.status', '<>', 'voided')
        .groupBy(['l.item_id', 'l.name'])
        .orderBy(sql`sum(l.amount_minor)`, 'desc')
        .limit(10)
        .$if(!!f.branchId, (qb) => qb.where('s.branch_id', '=', f.branchId!))
        .execute();
      const topups = await trx
        .selectFrom('app.canteen_topup')
        .select([
          'method',
          (eb) => eb.fn.countAll<string>().as('count'),
          (eb) => eb.fn.sum<string>('amount_minor').as('total'),
        ])
        .where(sql`(created_at at time zone ${t.timezone})::date`, '>=', f.from)
        .where(sql`(created_at at time zone ${t.timezone})::date`, '<=', f.to)
        .groupBy('method')
        .$if(!!f.branchId, (qb) => qb.where('branch_id', '=', f.branchId!))
        .execute();
      const wallets = await trx
        .selectFrom('app.canteen_wallet')
        .select([
          (eb) => eb.fn.countAll<string>().as('count'),
          (eb) => eb.fn.coalesce(eb.fn.sum<string>('balance_minor'), eb.val('0')).as('balance'),
          (eb) =>
            eb.fn
              .countAll<string>()
              .filterWhere(sql<boolean>`balance_minor < 0`)
              .as('negative'),
        ])
        .$if(!!f.branchId, (qb) => qb.where('branch_id', '=', f.branchId!))
        .executeTakeFirstOrThrow();
      const unpaid = await trx
        .selectFrom('app.canteen_sale')
        .select([
          (eb) => eb.fn.countAll<string>().as('count'),
          (eb) => eb.fn.coalesce(eb.fn.sum<string>('total_minor'), eb.val('0')).as('total'),
        ])
        .where('status', '=', 'unpaid')
        .$if(!!f.branchId, (qb) => qb.where('branch_id', '=', f.branchId!))
        .executeTakeFirstOrThrow();
      const overrides = await trx
        .selectFrom('app.canteen_sale')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('sale_date', '>=', f.from)
        .where('sale_date', '<=', f.to)
        .where(sql`cardinality(overridden)`, '>', 0)
        .$if(!!f.branchId, (qb) => qb.where('branch_id', '=', f.branchId!))
        .executeTakeFirstOrThrow();
      return {
        from: f.from,
        to: f.to,
        currency: t.currency,
        sales: sales.map((s) => ({
          payMethod: s.pay_method,
          status: s.status,
          count: Number(s.count),
          totalMinor: n(s.total),
          taxMinor: n(s.tax),
        })),
        topItems: top.map((i) => ({
          itemId: i.item_id,
          name: i.name,
          quantity: Number(i.quantity),
          amountMinor: n(i.amount),
        })),
        topups: topups.map((x) => ({
          method: x.method,
          count: Number(x.count),
          totalMinor: n(x.total),
        })),
        wallets: {
          count: Number(wallets.count),
          balanceMinor: n(wallets.balance),
          negative: Number(wallets.negative),
        },
        unpaid: { count: Number(unpaid.count), totalMinor: n(unpaid.total) },
        dietOverrides: Number(overrides.count),
      };
    });
  }

  /** The nightly wallet balance checks, and a check run now. */
  @Get('reports/balance-check')
  @RequirePermission(C.REPORTS)
  async balanceChecks(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, C.REPORTS, {});
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.canteen_balance_check')
        .selectAll()
        .orderBy('checked_on', 'desc')
        .limit(30)
        .execute();
      return {
        checks: rows.map((r) => ({
          checkedOn: r.checked_on,
          currency: r.currency,
          walletsMinor: n(r.wallets_minor),
          entriesMinor: n(r.entries_minor),
          ledgerMinor: n(r.ledger_minor),
          balanced:
            n(r.wallets_minor) === n(r.entries_minor) && n(r.entries_minor) === n(r.ledger_minor),
        })),
      };
    });
  }

  @Post('reports/balance-check')
  @RequirePermission(C.REPORTS)
  @HttpCode(200)
  async runBalanceCheck(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, C.REPORTS, {});
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => ({
      checks: await this.money.balanceCheck(trx, t.tenantId, localDate(new Date(), t.timezone)),
    }));
  }

  // ---------------------------------------------------------------- helpers

  private async item(ctx: RequestContext, trx: TenantTrx, id: string) {
    const i = await trx
      .selectFrom('app.canteen_item')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!i) throw notFound('Item');
    this.authz.authorize(ctx, C.MANAGE, { branchId: i.branch_id });
    return i;
  }

  private async menu(ctx: RequestContext, trx: TenantTrx, id: string, perms: string[]) {
    const m = await trx
      .selectFrom('app.canteen_menu')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!m) throw notFound('Menu');
    if (!perms.some((p) => this.authz.can(ctx, p, { branchId: m.branch_id }))) throw forbidden();
    return m;
  }

  /** A linked stock item must be a consumable of the same branch (D16: packaged goods). */
  private async checkStockItem(trx: TenantTrx, id: string | null | undefined, branchId: string) {
    if (!id) return;
    const s = await trx
      .selectFrom('app.inventory_item')
      .select(['branch_id', 'kind', 'archived_at'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('Stock item');
    if (s.branch_id !== branchId || s.kind !== 'consumable' || s.archived_at)
      throw conflict('bad_stock_item', 'Link a current consumable stock item of the same branch');
  }
}

/**
 * Closes a menu (by hand or by the nightly clock): placed pre-orders become uncollected,
 * and are refunded when the settings say so. Idempotent.
 */
export async function closeMenu(
  trx: TenantTrx,
  money: CanteenMoneyService,
  menuId: string,
  r: { today: string; userId: string | null; currency: string },
) {
  const s = await money.settings(trx, r.currency);
  const open = await trx
    .selectFrom('app.canteen_preorder as p')
    .innerJoin('app.canteen_sale as s', 's.id', 'p.sale_id')
    .selectAll('s')
    .select(['p.id as preorder_id'])
    .where('p.menu_id', '=', menuId)
    .where('p.status', '=', 'placed')
    .forUpdate('p')
    .execute();
  let refunded = 0;
  for (const o of open) {
    if (s.uncollected === 'refund' && o.status !== 'voided') {
      await money.reverseSale(trx, o as SaleRow, {
        memo: 'Pre-order not collected: refunded',
        occurredOn: r.today,
        userId: r.userId,
      });
      refunded++;
    }
    await trx
      .updateTable('app.canteen_preorder')
      .set({ status: 'uncollected', closed_at: new Date() })
      .where('id', '=', o.preorder_id)
      .execute();
  }
  await trx
    .updateTable('app.canteen_menu')
    .set({ closed_at: new Date() })
    .where('id', '=', menuId)
    .where('closed_at', 'is', null)
    .execute();
  return { uncollected: open.length, refunded };
}

function itemValues(b: z.infer<typeof itemBody>) {
  return {
    name: b.name,
    category: b.category,
    price_minor: b.priceMinor,
    food_type: b.foodType,
    contains: [...new Set(b.contains)],
    tax_rate_bp: b.taxRateBp,
    inventory_item_id: b.inventoryItemId ?? null,
    available: b.available,
  };
}

function dup(code: string, message: string) {
  return (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw conflict(code, message);
    throw e;
  };
}
