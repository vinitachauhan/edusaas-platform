import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { localDate } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { ACCOUNTS, LedgerService } from '../fees/ledger.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const MANAGE = 'inventory.manage';
/** Quantities to three decimals (kilograms, litres). */
const qty = z
  .number()
  .positive()
  .max(1_000_000_000)
  .refine((n) => Math.abs(n * 1000 - Math.round(n * 1000)) < 1e-6, 'At most three decimals');

type ItemRow = {
  id: string;
  branch_id: string;
  name: string;
  sku: string | null;
  kind: 'asset' | 'consumable';
  unit: string;
  reorder_level: string;
  on_hand: string;
  archived_at: Date | null;
};

const itemView = (i: ItemRow) => ({
  id: i.id,
  branchId: i.branch_id,
  name: i.name,
  sku: i.sku,
  kind: i.kind,
  unit: i.unit,
  reorderLevel: Number(i.reorder_level),
  onHand: Number(i.on_hand),
  low: Number(i.on_hand) <= Number(i.reorder_level),
  archived: !!i.archived_at,
});

/** Inventory (ADR 0014 section 6): stock moves only by movements; purchases reach the ledger. */
@Controller('v1/inventory')
export class InventoryController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly ledger: LedgerService,
  ) {}

  @Get('items')
  @RequirePermission(MANAGE)
  async items(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        branchId: uuid.optional(),
        low: z.enum(['1']).optional(),
        archived: z.enum(['1']).optional(),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      let query = trx.selectFrom('app.inventory_item').selectAll().orderBy('name');
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      if (!f.archived) query = query.where('archived_at', 'is', null);
      if (f.low) query = query.whereRef('on_hand', '<=', 'reorder_level');
      const rows = (await query.execute()).filter((i) =>
        this.authz.can(ctx, MANAGE, { branchId: i.branch_id }),
      );
      return { items: rows.map(itemView) };
    });
  }

  @Post('items')
  @RequirePermission(MANAGE)
  async addItem(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      itemBody.safeExtend({ branchId: uuid, kind: z.enum(['asset', 'consumable']) }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      const i = await trx
        .insertInto('app.inventory_item')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          sku: b.sku,
          kind: b.kind,
          unit: b.unit,
          reorder_level: b.reorderLevel,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('item_exists', 'An item with this name or SKU already exists'));
      await this.audit.record(
        trx,
        ctx,
        'inventory.item_added',
        { type: 'inventory_item', id: i.id },
        {
          name: i.name,
        },
      );
      return { item: itemView(i) };
    });
  }

  @Put('items/:itemId')
  @RequirePermission(MANAGE)
  async updateItem(@Param('itemId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const itemId = parse(uuid, id);
    const b = parse(itemBody.safeExtend({ archived: z.boolean().default(false) }), body);
    return this.db.run(ctx, async (trx) => {
      const i = await this.item(ctx, trx, itemId);
      const row = await trx
        .updateTable('app.inventory_item')
        .set({
          name: b.name,
          sku: b.sku,
          unit: b.unit,
          reorder_level: b.reorderLevel,
          archived_at: b.archived ? (i.archived_at ?? new Date()) : null,
        })
        .where('id', '=', itemId)
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('item_exists', 'An item with this name or SKU already exists'));
      await this.audit.record(
        trx,
        ctx,
        'inventory.item_updated',
        { type: 'inventory_item', id: itemId },
        b,
      );
      return { item: itemView(row) };
    });
  }

  @Get('items/:itemId/movements')
  @RequirePermission(MANAGE)
  async movements(@Param('itemId') id: string, @Ctx() ctx: RequestContext) {
    const itemId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const i = await this.item(ctx, trx, itemId);
      const rows = await trx
        .selectFrom('app.inventory_movement as m')
        .leftJoin('app.staff as s', 's.id', 'm.staff_id')
        .leftJoin('app.inventory_purchase as p', 'p.id', 'm.purchase_id')
        .select([
          'm.id',
          'm.kind',
          'm.quantity',
          'm.issued_to',
          's.full_name as staff_name',
          'm.note',
          'm.at',
          'p.supplier',
          'p.invoice_no',
        ])
        .where('m.item_id', '=', itemId)
        .orderBy('m.at', 'desc')
        .limit(200)
        .execute();
      return {
        item: itemView(i),
        movements: rows.map((m) => ({
          id: m.id,
          kind: m.kind,
          quantity: Number(m.quantity),
          issuedTo: m.staff_name ?? m.issued_to,
          note: m.note,
          supplier: m.supplier,
          invoiceNo: m.invoice_no,
          at: m.at.toISOString(),
        })),
      };
    });
  }

  /**
   * Issue, return, adjust or dispose. The quantity is always positive except for an
   * adjustment, which is signed. The database refuses a movement that would take stock
   * below zero, even when two issues race.
   */
  @Post('items/:itemId/movements')
  @RequirePermission(MANAGE)
  async move(@Param('itemId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const itemId = parse(uuid, id);
    const b = parse(
      z
        .object({
          kind: z.enum(['issue', 'return', 'adjust', 'dispose']),
          quantity: z
            .number()
            .refine((n) => n !== 0 && Math.abs(n) <= 1_000_000_000, 'Not a quantity'),
          issuedTo: optText(200),
          staffId: uuid.nullish(),
          note: optText(500),
        })
        .refine((m) => m.kind === 'adjust' || m.quantity > 0, {
          message: 'Give a positive quantity',
          path: ['quantity'],
        })
        .refine((m) => m.kind !== 'adjust' || !!m.note, {
          message: 'Say why the stock is adjusted',
          path: ['note'],
        }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const i = await this.item(ctx, trx, itemId);
      if (i.archived_at) throw conflict('item_archived', 'This item is archived');
      if (b.staffId) {
        const s = await trx
          .selectFrom('app.staff')
          .select('branch_id')
          .where('id', '=', b.staffId)
          .executeTakeFirst();
        if (!s) throw notFound('Staff member');
      }
      const signed = b.kind === 'issue' || b.kind === 'dispose' ? -b.quantity : b.quantity;
      const m = await trx
        .insertInto('app.inventory_movement')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          item_id: itemId,
          kind: b.kind,
          quantity: signed,
          issued_to: b.issuedTo,
          staff_id: b.staffId ?? null,
          note: b.note,
          by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23514')
            throw conflict('insufficient_stock', `Only ${Number(i.on_hand)} ${i.unit} in stock`);
          throw e;
        });
      const after = await trx
        .selectFrom('app.inventory_item')
        .selectAll()
        .where('id', '=', itemId)
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        `inventory.${b.kind}`,
        { type: 'inventory_item', id: itemId },
        {
          movementId: m.id,
          quantity: signed,
          onHand: Number(after.on_hand),
        },
      );
      return { item: itemView(after) };
    });
  }

  @Get('purchases')
  @RequirePermission(MANAGE)
  async purchases(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.inventory_purchase')
        .selectAll()
        .orderBy('purchased_on', 'desc')
        .limit(200);
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      const rows = (await query.execute()).filter((p) =>
        this.authz.can(ctx, MANAGE, { branchId: p.branch_id }),
      );
      return {
        purchases: rows.map((p) => ({
          id: p.id,
          branchId: p.branch_id,
          supplier: p.supplier,
          invoiceNo: p.invoice_no,
          purchasedOn: p.purchased_on,
          paidFrom: p.paid_from,
          totalMinor: Number(p.total_minor),
          currency: p.currency,
          note: p.note,
        })),
      };
    });
  }

  /**
   * A purchase entry: stock in for each line, and one balanced ledger entry (consumables
   * to supplies expense, assets to fixed assets; credited to bank, cash or payables).
   */
  @Post('purchases')
  @RequirePermission(MANAGE)
  async purchase(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        supplier: text(200),
        invoiceNo: optText(60),
        purchasedOn: isoDate,
        paidFrom: z.enum(['bank', 'cash', 'payable']),
        note: optText(500),
        lines: z
          .array(
            z.object({
              itemId: uuid,
              quantity: qty,
              unitCostMinor: z.number().int().min(0).max(1_000_000_000),
            }),
          )
          .min(1)
          .max(200),
      }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    const t = requireTenant(ctx);
    if (b.purchasedOn > localDate(new Date(), t.timezone))
      throw badRequest('future_date', 'A purchase cannot be dated ahead of today');
    return this.db.run(ctx, async (trx) => {
      const items = await trx
        .selectFrom('app.inventory_item')
        .selectAll()
        .where(
          'id',
          'in',
          b.lines.map((l) => l.itemId),
        )
        .execute();
      for (const l of b.lines) {
        const i = items.find((x) => x.id === l.itemId);
        if (!i) throw notFound('Item');
        if (i.branch_id !== b.branchId)
          throw badRequest('other_branch', `${i.name} is stocked at another branch`);
        if (i.archived_at) throw conflict('item_archived', `${i.name} is archived`);
      }
      const lines = b.lines.map((l) => ({
        ...l,
        amountMinor: Math.round(l.quantity * l.unitCostMinor),
        kind: items.find((x) => x.id === l.itemId)!.kind,
      }));
      const total = lines.reduce((s, l) => s + l.amountMinor, 0);
      if (total <= 0) throw badRequest('zero_total', 'The purchase has no value');
      const userId = requireSession(ctx).userId;
      const p = await trx
        .insertInto('app.inventory_purchase')
        .values({
          tenant_id: t.tenantId,
          branch_id: b.branchId,
          supplier: b.supplier,
          invoice_no: b.invoiceNo,
          purchased_on: b.purchasedOn,
          paid_from: b.paidFrom,
          currency: t.currency,
          total_minor: total,
          note: b.note,
          created_by_user_id: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.inventory_purchase_line')
        .values(
          lines.map((l) => ({
            tenant_id: t.tenantId,
            purchase_id: p.id,
            item_id: l.itemId,
            quantity: l.quantity,
            unit_cost_minor: l.unitCostMinor,
            amount_minor: l.amountMinor,
          })),
        )
        .execute();
      await trx
        .insertInto('app.inventory_movement')
        .values(
          lines.map((l) => ({
            tenant_id: t.tenantId,
            item_id: l.itemId,
            kind: 'purchase' as const,
            quantity: l.quantity,
            purchase_id: p.id,
            note: b.invoiceNo ? `Invoice ${b.invoiceNo}` : null,
            by_user_id: userId,
          })),
        )
        .execute();
      const consumables = lines
        .filter((l) => l.kind === 'consumable')
        .reduce((s, l) => s + l.amountMinor, 0);
      const assets = total - consumables;
      const credit =
        b.paidFrom === 'bank'
          ? ACCOUNTS.bank
          : b.paidFrom === 'cash'
            ? ACCOUNTS.cash
            : ACCOUNTS.accountsPayable;
      const entry = await this.ledger.post(trx, {
        tenantId: t.tenantId,
        branchId: b.branchId,
        kind: 'purchase',
        occurredOn: b.purchasedOn,
        memo: `Purchase from ${b.supplier}${b.invoiceNo ? ` (${b.invoiceNo})` : ''}`.slice(0, 200),
        sourceType: 'inventory_purchase',
        sourceId: p.id,
        idempotencyKey: `purchase:${p.id}`,
        currency: t.currency,
        userId,
        lines: [
          ...(consumables > 0
            ? [{ account: ACCOUNTS.expense('supplies'), amountMinor: consumables }]
            : []),
          ...(assets > 0 ? [{ account: ACCOUNTS.fixedAssets, amountMinor: assets }] : []),
          { account: credit, amountMinor: -total },
        ],
      });
      await this.audit.record(
        trx,
        ctx,
        'inventory.purchased',
        { type: 'inventory_purchase', id: p.id },
        {
          supplier: b.supplier,
          totalMinor: total,
          lines: lines.length,
          ledgerEntryId: entry.id,
        },
      );
      return { purchaseId: p.id, totalMinor: total, ledgerEntryId: entry.id };
    });
  }

  private async item(ctx: RequestContext, trx: TenantTrx, id: string) {
    const i = await trx
      .selectFrom('app.inventory_item')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!i) throw notFound('Item');
    this.authz.authorize(ctx, MANAGE, { branchId: i.branch_id });
    return i;
  }
}

const itemBody = z.object({
  name: text(120),
  sku: optText(40),
  unit: text(20).default('pcs'),
  reorderLevel: z.number().min(0).max(1_000_000_000).default(0),
});

function dup(code: string, message: string) {
  return (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw conflict(code, message);
    throw e;
  };
}
