import { Body, Controller, Get, HttpCode, Inject, Param, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { CANTEEN_TOPUP_METHODS, localDate, preorderOpen } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { FeesService, type GatewayAccountRow, n } from '../fees/fees.service';
import { HrService } from '../hr/hr.service';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { CanteenMoneyService, type WalletRow } from './canteen-money.service';
import { C, CanteenService, type HolderInfo, type SaleRow, saleView } from './canteen.service';

const minor = z.number().int().min(0).max(1_000_000_000);
const positive = z.number().int().min(1).max(100_000_000);
const key = z.string().trim().min(8).max(200);
const counter = z.string().trim().min(1).max(40).default('Counter');
const holderRef = {
  studentId: uuid.nullish(),
  staffId: uuid.nullish(),
};
const oneHolder = <T extends { studentId?: string | null; staffId?: string | null }>(x: T) =>
  !!x.studentId !== !!x.staffId;
const line = z.object({ itemId: uuid, quantity: z.number().int().min(1).max(100) });
const saleBody = z.object({
  ...holderRef,
  payMethod: z.enum(['wallet', 'fee_account', 'cash']),
  lines: z.array(line).min(1).max(50),
  idempotencyKey: key,
  overrideReason: z.string().trim().min(3).max(300).nullish(),
});
const PHOTO_SECONDS = 300;

const walletView = (w: WalletRow) => ({
  id: w.id,
  branchId: w.branch_id,
  studentId: w.student_id,
  staffId: w.staff_id,
  currency: w.currency,
  balanceMinor: n(w.balance_minor),
  dailyLimitMinor: w.daily_limit_minor === null ? null : n(w.daily_limit_minor),
  blockedCategories: w.blocked_categories,
  blockedItemIds: w.blocked_item_ids,
  hasCard: !!w.card_uid,
});

/** The counter, wallets, top-ups, refunds and pre-orders (ADR 0016 sections 2 to 4). */
@Controller('v1/canteen')
export class CanteenCounterController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly canteen: CanteenService,
    private readonly money: CanteenMoneyService,
    private readonly fees: FeesService,
    private readonly hr: HrService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  // ---------------------------------------------------------------- counter

  /**
   * Finds who is at the counter: by code (admission or employee number, or the wallet
   * card a reader types in) or by name. One match comes with the photo, balance, diet
   * and today's pre-orders.
   */
  @Get('counter/lookup')
  @RequirePermission(C.SELL)
  async lookup(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z
        .object({
          branchId: uuid,
          code: z.string().trim().min(1).max(64).optional(),
          q: z.string().trim().min(2).max(100).optional(),
        })
        .refine((x) => !!x.code !== !!x.q, { message: 'Give a code or a name', path: ['code'] }),
      q,
    );
    this.authz.authorize(ctx, C.SELL, { branchId: f.branchId });
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const found: { studentId?: string; staffId?: string }[] = [];
      if (f.code) {
        const code = f.code.toLowerCase();
        const card = await trx
          .selectFrom('app.canteen_wallet')
          .select(['student_id', 'staff_id'])
          .where('card_uid', '=', f.code)
          .executeTakeFirst();
        if (card)
          found.push(
            card.student_id ? { studentId: card.student_id } : { staffId: card.staff_id! },
          );
        else {
          const s = await trx
            .selectFrom('app.student')
            .select('id')
            .where((eb) => eb(eb.fn('lower', ['admission_no']), '=', code))
            .where('status', '=', 'active')
            .limit(2)
            .execute();
          const st = await trx
            .selectFrom('app.staff')
            .select('id')
            .where((eb) => eb(eb.fn('lower', ['employee_no']), '=', code))
            .where('status', '=', 'active')
            .limit(2)
            .execute();
          found.push(...s.map((x) => ({ studentId: x.id })), ...st.map((x) => ({ staffId: x.id })));
        }
      } else {
        const like = `%${f.q!.replace(/[\\%_]/g, (m) => `\\${m}`).toLowerCase()}%`;
        const s = await trx
          .selectFrom('app.student')
          .select('id')
          .where((eb) => eb(eb.fn('lower', ['full_name']), 'like', like))
          .where('status', '=', 'active')
          .where('branch_id', '=', f.branchId)
          .orderBy('full_name')
          .limit(10)
          .execute();
        const st = await trx
          .selectFrom('app.staff')
          .select('id')
          .where((eb) => eb(eb.fn('lower', ['full_name']), 'like', like))
          .where('status', '=', 'active')
          .where('branch_id', '=', f.branchId)
          .orderBy('full_name')
          .limit(5)
          .execute();
        found.push(...s.map((x) => ({ studentId: x.id })), ...st.map((x) => ({ staffId: x.id })));
      }
      const today = localDate(new Date(), t.timezone);
      const people = [];
      for (const ref of found) {
        const h = await this.canteen.holder(ctx, trx, ref, [C.SELL]).catch(() => null);
        if (h) people.push(await this.person(trx, h, today, found.length === 1));
      }
      return { today, people };
    });
  }

  /** Everyone with a wallet in the branch, for the counter to keep working offline. */
  @Get('counter/roster')
  @RequirePermission(C.SELL)
  async roster(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid }), q);
    this.authz.authorize(ctx, C.SELL, { branchId: f.branchId });
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.canteen_wallet as w')
        .leftJoin('app.student as s', 's.id', 'w.student_id')
        .leftJoin('app.staff as st', 'st.id', 'w.staff_id')
        .selectAll('w')
        .select([
          (eb) => eb.fn.coalesce('s.full_name', 'st.full_name').as('name'),
          (eb) => eb.fn.coalesce('s.admission_no', 'st.employee_no').as('code'),
          's.allergies',
          's.diets',
        ])
        .where('w.branch_id', '=', f.branchId)
        .where((eb) => eb.or([eb('s.status', '=', 'active'), eb('st.status', '=', 'active')]))
        .orderBy('name')
        .limit(20_000)
        .execute();
      return {
        at: new Date().toISOString(),
        people: rows.map((r) => ({
          ...walletView(r as WalletRow),
          name: r.name,
          code: r.code,
          cardUid: r.card_uid,
          allergies: r.allergies ?? [],
          diets: r.diets ?? [],
        })),
      };
    });
  }

  // ---------------------------------------------------------------- sales

  @Post('sales')
  @RequirePermission(C.SELL)
  async sell(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      saleBody
        .safeExtend({ branchId: uuid, counter })
        .refine((x) => x.payMethod === 'cash' || oneHolder(x), {
          message: 'Give a student or a staff member',
          path: ['studentId'],
        }),
      body,
    );
    this.authz.authorize(ctx, C.SELL, { branchId: b.branchId });
    const r = await this.db.run(ctx, (trx) => this.canteen.sell(ctx, trx, b));
    this.fees.kick(requireTenant(ctx).tenantId);
    return r;
  }

  /**
   * Sales the counter made while offline, in order. Each is its own transaction and is
   * recorded once by its key, so a retried sync never charges twice.
   */
  @Post('sales/sync')
  @RequirePermission(C.SELL)
  @HttpCode(200)
  async sync(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        counter,
        sales: z
          .array(
            saleBody
              .safeExtend({ soldAt: z.iso.datetime({ offset: true }) })
              .refine((x) => x.payMethod === 'cash' || oneHolder(x), {
                message: 'Give a student or a staff member',
                path: ['studentId'],
              }),
          )
          .min(1)
          .max(100),
      }),
      body,
    );
    this.authz.authorize(ctx, C.SELL, { branchId: b.branchId });
    const results = [];
    for (const s of b.sales) {
      try {
        const r = await this.db.run(ctx, (trx) =>
          this.canteen.sell(ctx, trx, {
            ...s,
            branchId: b.branchId,
            counter: b.counter,
            offline: true,
          }),
        );
        results.push({
          idempotencyKey: s.idempotencyKey,
          ok: true,
          saleId: r.sale.id,
          status: r.sale.status,
          replayed: r.replayed,
          balanceMinor: r.balanceMinor,
        });
      } catch (e) {
        results.push({
          idempotencyKey: s.idempotencyKey,
          ok: false,
          error: e instanceof AppError ? e.code : 'failed',
          message: (e as Error).message.slice(0, 200),
        });
      }
    }
    this.fees.kick(requireTenant(ctx).tenantId);
    return { results };
  }

  @Get('sales')
  @RequirePermission(C.SELL)
  async sales(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const f = parse(
      z.object({
        branchId: uuid,
        date: isoDate.default(localDate(new Date(), t.timezone)),
        status: z.enum(['completed', 'unpaid', 'voided']).optional(),
      }),
      q,
    );
    if (
      ![C.SELL, C.COLLECT, C.REPORTS].some((p) => this.authz.can(ctx, p, { branchId: f.branchId }))
    )
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.canteen_sale as s')
        .leftJoin('app.student as st', 'st.id', 's.student_id')
        .leftJoin('app.staff as sf', 'sf.id', 's.staff_id')
        .selectAll('s')
        .select((eb) => eb.fn.coalesce('st.full_name', 'sf.full_name').as('holder'))
        .where('s.branch_id', '=', f.branchId)
        .orderBy('s.sold_at', 'desc')
        .limit(300);
      query =
        f.status === 'unpaid'
          ? query.where('s.status', '=', 'unpaid')
          : query.where('s.sale_date', '=', f.date);
      if (f.status && f.status !== 'unpaid') query = query.where('s.status', '=', f.status);
      const rows = await query.execute();
      return {
        date: f.date,
        sales: rows.map((s) => saleView(s as SaleRow & { holder: string | null })),
      };
    });
  }

  /** Voids a sale: the money back to the wallet, the stock back on the shelf. */
  @Post('sales/:saleId/void')
  @RequirePermission(C.MANAGE)
  @HttpCode(200)
  async void(@Param('saleId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const saleId = parse(uuid, id);
    const b = parse(z.object({ reason: text(300) }), body);
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const s = await this.sale(ctx, trx, saleId, [C.MANAGE, C.COLLECT]);
      const pre = await trx
        .selectFrom('app.canteen_preorder')
        .select(['id', 'status'])
        .where('sale_id', '=', s.id)
        .executeTakeFirst();
      if (pre && pre.status === 'collected')
        throw conflict('collected', 'This pre-order was collected; refund the wallet instead');
      const r = await this.money.reverseSale(trx, s, {
        memo: `Canteen sale voided: ${b.reason}`,
        occurredOn: localDate(new Date(), t.timezone),
        userId: requireSession(ctx).userId,
      });
      if (pre)
        await trx
          .updateTable('app.canteen_preorder')
          .set({ status: 'cancelled', closed_at: new Date() })
          .where('id', '=', pre.id)
          .execute();
      await this.audit.record(
        trx,
        ctx,
        'canteen.sale_voided',
        { type: 'canteen_sale', id: s.id },
        { reason: b.reason, totalMinor: n(s.total_minor), studentId: s.student_id },
      );
      return { ok: true, balanceMinor: r.balanceMinor };
    });
  }

  /** An unpaid sale (offline, past the allowance) settled at the office. */
  @Post('sales/:saleId/settle')
  @RequirePermission(C.COLLECT)
  @HttpCode(200)
  async settle(@Param('saleId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const saleId = parse(uuid, id);
    const b = parse(z.object({ method: z.enum(['cash', 'wallet']) }), body);
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const s = await this.sale(ctx, trx, saleId, [C.COLLECT]);
      if (s.status !== 'unpaid') throw conflict('not_unpaid', 'This sale is not unpaid');
      await this.money.settle(
        trx,
        s,
        b.method,
        localDate(new Date(), t.timezone),
        requireSession(ctx).userId,
      );
      await this.audit.record(
        trx,
        ctx,
        'canteen.sale_settled',
        { type: 'canteen_sale', id: s.id },
        { method: b.method, totalMinor: n(s.total_minor) },
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- wallets

  /** For students, parents and staff: their own and their children's wallets. */
  @Get('mine')
  @RequirePermission(C.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const t = requireTenant(ctx);
    const subject = ctx.member!.subject;
    return this.db.run(ctx, async (trx) => {
      const refs: { studentId?: string; staffId?: string }[] = [
        ...new Set([...subject.studentIds, ...subject.childStudentIds]),
      ].map((studentId) => ({ studentId }));
      const me = await this.hr.myOptional(ctx, trx);
      if (me) refs.push({ staffId: me.id });
      const today = localDate(new Date(), t.timezone);
      const people = [];
      for (const ref of refs) {
        const h = await this.canteen.holder(ctx, trx, ref, [C.VIEW]).catch(() => null);
        if (!h) continue;
        people.push(await this.account(trx, h, today, ctx));
      }
      const settings = await this.money.settings(trx, t.currency);
      return {
        today,
        currency: t.currency,
        paymentMode: settings.paymentMode,
        onlineTopups: !!(await this.pickAccount(trx, null)),
        people,
      };
    });
  }

  /** One person's wallet with its entries, for the office or a parent. */
  @Get('wallets/for')
  @RequirePermission(C.VIEW)
  async walletFor(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object(holderRef).refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      q,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const h = await this.canteen.holder(ctx, trx, f, [C.VIEW, C.COLLECT, C.REFUND]);
      return this.account(trx, h, localDate(new Date(), t.timezone), ctx);
    });
  }

  /** Wallets of a branch for the office: search, low and negative balances. */
  @Get('wallets')
  @RequirePermission(C.COLLECT)
  async wallets(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        branchId: uuid,
        q: z.string().trim().max(100).optional(),
        filter: z.enum(['all', 'negative', 'unpaid']).default('all'),
      }),
      q,
    );
    if (
      ![C.COLLECT, C.REFUND, C.REPORTS].some((p) =>
        this.authz.can(ctx, p, { branchId: f.branchId }),
      )
    )
      throw forbidden();
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.canteen_wallet as w')
        .leftJoin('app.student as s', 's.id', 'w.student_id')
        .leftJoin('app.staff as st', 'st.id', 'w.staff_id')
        .selectAll('w')
        .select([
          (eb) => eb.fn.coalesce('s.full_name', 'st.full_name').as('name'),
          (eb) => eb.fn.coalesce('s.admission_no', 'st.employee_no').as('code'),
          (eb) =>
            eb
              .selectFrom('app.canteen_sale as u')
              .select((e2) => e2.fn.countAll<string>().as('c'))
              .whereRef('u.wallet_id', '=', 'w.id')
              .where('u.status', '=', 'unpaid')
              .as('unpaid'),
        ])
        .where('w.branch_id', '=', f.branchId)
        .orderBy('name')
        .limit(500);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`).toLowerCase()}%`;
        query = query.where((eb) =>
          eb.or([
            eb(eb.fn('lower', ['s.full_name']), 'like', like),
            eb(eb.fn('lower', ['st.full_name']), 'like', like),
            eb(eb.fn('lower', ['s.admission_no']), '=', f.q!.toLowerCase()),
            eb(eb.fn('lower', ['st.employee_no']), '=', f.q!.toLowerCase()),
          ]),
        );
      }
      if (f.filter === 'negative') query = query.where(sql<boolean>`w.balance_minor < 0`);
      const rows = (await query.execute()).filter(
        (r) => f.filter !== 'unpaid' || Number(r.unpaid) > 0,
      );
      return {
        wallets: rows.map((r) => ({
          ...walletView(r as WalletRow),
          name: r.name,
          code: r.code,
          unpaidSales: Number(r.unpaid ?? 0),
        })),
      };
    });
  }

  /** Parents' controls: a daily limit, and categories or items the child may not buy. */
  @Put('wallets/controls')
  @RequirePermission(C.VIEW)
  async controls(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          ...holderRef,
          dailyLimitMinor: minor.nullable(),
          blockedCategories: z.array(z.string().trim().min(1).max(60)).max(50),
          blockedItemIds: z.array(uuid).max(200),
        })
        .refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      body,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const h = await this.canteen.holder(ctx, trx, b, [C.ORDER, C.MANAGE]);
      const w = await this.money.ensureWallet(trx, t.tenantId, h.holder, h.branchId, t.currency);
      await trx
        .updateTable('app.canteen_wallet')
        .set({
          daily_limit_minor: b.dailyLimitMinor,
          blocked_categories: [...new Set(b.blockedCategories)],
          blocked_item_ids: [...new Set(b.blockedItemIds)],
        })
        .where('id', '=', w.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'canteen.controls_changed',
        { type: 'canteen_wallet', id: w.id },
        {
          dailyLimitMinor: b.dailyLimitMinor,
          blockedCategories: b.blockedCategories.length,
          blockedItems: b.blockedItemIds.length,
        },
      );
      return { wallet: walletView((await this.money.walletById(trx, w.id))!) };
    });
  }

  /** Links the card a counter reader types in (or unlinks it). */
  @Put('wallets/card')
  @RequirePermission(C.MANAGE)
  async card(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({ ...holderRef, cardUid: z.string().trim().min(4).max(64).nullable() })
        .refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      body,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const h = await this.canteen.holder(ctx, trx, b, [C.MANAGE]);
      const w = await this.money.ensureWallet(trx, t.tenantId, h.holder, h.branchId, t.currency);
      await trx
        .updateTable('app.canteen_wallet')
        .set({ card_uid: b.cardUid })
        .where('id', '=', w.id)
        .execute()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23505')
            throw conflict('card_in_use', 'This card is linked to someone else');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'canteen.card_linked',
        { type: 'canteen_wallet', id: w.id },
        {
          linked: !!b.cardUid,
        },
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- top-ups and refunds

  /** Money taken at the office (cash, UPI, card machine, bank transfer). */
  @Post('topups')
  @RequirePermission(C.COLLECT)
  async topup(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          ...holderRef,
          amountMinor: positive,
          method: z.enum(CANTEEN_TOPUP_METHODS),
          reference: optText(120),
          idempotencyKey: key,
        })
        .refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      body,
    );
    const t = requireTenant(ctx);
    const r = await this.db.run(ctx, async (trx) => {
      const h = await this.canteen.holder(ctx, trx, b, [C.COLLECT]);
      const wallet = await this.money.ensureWallet(
        trx,
        t.tenantId,
        h.holder,
        h.branchId,
        t.currency,
      );
      const res = await this.money.topup(trx, {
        tenantId: t.tenantId,
        tenantName: t.name,
        country: t.country,
        wallet,
        amountMinor: b.amountMinor,
        method: b.method,
        source: 'manual',
        paidOn: localDate(new Date(), t.timezone),
        reference: b.reference,
        idempotencyKey: b.idempotencyKey,
        userId: requireSession(ctx).userId,
      });
      if (res.created)
        await this.audit.record(
          trx,
          ctx,
          'canteen.topup',
          { type: 'canteen_topup', id: res.topup.id },
          {
            amountMinor: b.amountMinor,
            method: b.method,
            walletId: wallet.id,
          },
        );
      const w = await this.money.walletById(trx, wallet.id);
      return {
        topup: {
          id: res.topup.id,
          receiptNo: res.topup.receipt_no,
          amountMinor: n(res.topup.amount_minor),
          method: res.topup.method,
        },
        replayed: !res.created,
        balanceMinor: n(w.balance_minor),
      };
    });
    this.fees.kick(t.tenantId);
    return r;
  }

  /** Starts an online top-up on the organisation's own gateway; its hosted page takes over. */
  @Post('topups/checkout')
  @RequirePermission(C.PAY)
  async checkout(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({ ...holderRef, amountMinor: positive })
        .refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      body,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const h = await this.canteen.holder(ctx, trx, b, [C.PAY]);
      const account = await this.pickAccount(trx, h.branchId);
      if (!account)
        throw conflict('no_gateway', 'Online top-up is not set up; please top up at the office');
      const wallet = await this.money.ensureWallet(
        trx,
        t.tenantId,
        h.holder,
        h.branchId,
        t.currency,
      );
      const c = await trx
        .insertInto('app.fee_checkout')
        .values({
          tenant_id: t.tenantId,
          student_id: h.kind === 'student' ? h.id : null,
          account_id: account.id,
          invoice_ids: [],
          amount_minor: b.amountMinor,
          currency: t.currency,
          created_by_user_id: requireSession(ctx).userId,
          purpose: 'canteen_topup',
          canteen_wallet_id: wallet.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const web = this.env.WEB_APP_URL ?? this.env.CORS_ORIGINS.split(',')[0]!.trim();
      const link = await this.fees.gateway(account).createPaymentLink(this.fees.creds(account), {
        checkoutId: c.id,
        amountMinor: b.amountMinor,
        platformFeeMinor: 0,
        currency: t.currency,
        description: `${t.name}: canteen top-up for ${h.name}`.slice(0, 200),
        customer: { name: h.name, email: null, phone: null },
        returnUrl: `${web}/canteen/mine`,
      });
      await trx
        .updateTable('app.fee_checkout')
        .set({ url: link.url, gateway_ref: link.ref })
        .where('id', '=', c.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'canteen.checkout_created',
        { type: 'fee_checkout', id: c.id },
        {
          walletId: wallet.id,
          amountMinor: b.amountMinor,
          accountId: account.id,
        },
      );
      return { checkoutId: c.id, url: link.url, amountMinor: b.amountMinor, currency: t.currency };
    });
  }

  @Get('topups/checkout/:checkoutId')
  @RequirePermission(C.VIEW)
  async checkoutStatus(@Param('checkoutId') id: string, @Ctx() ctx: RequestContext) {
    const cid = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const c = await trx
        .selectFrom('app.fee_checkout')
        .selectAll()
        .where('id', '=', cid)
        .where('purpose', '=', 'canteen_topup')
        .executeTakeFirst();
      if (!c) throw notFound('Checkout');
      const w = await this.money.walletById(trx, c.canteen_wallet_id!);
      await this.canteen.holder(ctx, trx, { studentId: w.student_id, staffId: w.staff_id }, [
        C.VIEW,
        C.PAY,
      ]);
      const topup = c.canteen_topup_id
        ? await trx
            .selectFrom('app.canteen_topup')
            .select(['id', 'receipt_no'])
            .where('id', '=', c.canteen_topup_id)
            .executeTakeFirst()
        : null;
      return {
        id: c.id,
        status: c.status,
        amountMinor: n(c.amount_minor),
        currency: c.currency,
        topup: topup ? { id: topup.id, receiptNo: topup.receipt_no } : null,
        balanceMinor: n(w.balance_minor),
      };
    });
  }

  @Post('refunds')
  @RequirePermission(C.REFUND)
  async refund(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        walletId: uuid,
        amountMinor: positive,
        method: z.enum(['cash', 'bank_transfer']),
        reference: optText(120),
        reason: z.string().trim().min(3).max(300),
      }),
      body,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const w = await this.money.walletById(trx, b.walletId, true);
      await this.canteen.holder(ctx, trx, { studentId: w.student_id, staffId: w.staff_id }, [
        C.REFUND,
      ]);
      const r = await this.money.refund(trx, {
        tenantId: t.tenantId,
        wallet: w,
        amountMinor: b.amountMinor,
        method: b.method,
        reference: b.reference,
        reason: b.reason,
        occurredOn: localDate(new Date(), t.timezone),
        userId: requireSession(ctx).userId,
      });
      await this.audit.record(
        trx,
        ctx,
        'canteen.refund',
        { type: 'canteen_refund', id: r.refund.id },
        {
          walletId: w.id,
          amountMinor: b.amountMinor,
          method: b.method,
          reason: b.reason,
        },
      );
      return { refundId: r.refund.id, balanceMinor: r.balanceMinor };
    });
  }

  // ---------------------------------------------------------------- pre-orders

  /** A parent, student or staff member pre-orders from a menu before its cut-off. */
  @Post('preorders')
  @RequirePermission(C.ORDER)
  async preorder(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          menuId: uuid,
          ...holderRef,
          payMethod: z.enum(['wallet', 'fee_account']).default('wallet'),
          lines: z.array(line).min(1).max(20),
          idempotencyKey: key,
        })
        .refine(oneHolder, { message: 'Give one person', path: ['studentId'] }),
      body,
    );
    const r = await this.db.run(ctx, async (trx) => {
      const m = await trx
        .selectFrom('app.canteen_menu')
        .selectAll()
        .where('id', '=', b.menuId)
        .forUpdate()
        .executeTakeFirst();
      if (!m) throw notFound('Menu');
      const h = await this.canteen.holder(ctx, trx, b, [C.ORDER]);
      const prior = await trx
        .selectFrom('app.canteen_sale as s')
        .innerJoin('app.canteen_preorder as p', 'p.sale_id', 's.id')
        .select(['p.id', 's.id as sale_id'])
        .where('s.idempotency_key', '=', b.idempotencyKey)
        .executeTakeFirst();
      if (prior) return { preorderId: prior.id, saleId: prior.sale_id, replayed: true };
      if (
        !preorderOpen({ preorderCutoffAt: m.preorder_cutoff_at, closedAt: m.closed_at }, new Date())
      )
        throw conflict('preorders_closed', 'Pre-orders for this menu are closed');
      const onMenu = await trx
        .selectFrom('app.canteen_menu_item as mi')
        .select([
          'mi.item_id',
          'mi.max_preorders',
          (eb) =>
            eb
              .selectFrom('app.canteen_sale_line as l')
              .innerJoin('app.canteen_preorder as p', 'p.sale_id', 'l.sale_id')
              .select((e2) => e2.fn.coalesce(e2.fn.sum<string>('l.quantity'), e2.val('0')).as('q'))
              .whereRef('p.menu_id', '=', 'mi.menu_id')
              .whereRef('l.item_id', '=', 'mi.item_id')
              .where('p.status', 'in', ['placed', 'collected'])
              .as('ordered'),
        ])
        .where('mi.menu_id', '=', m.id)
        .execute();
      const byItem = new Map(onMenu.map((x) => [x.item_id, x]));
      for (const l of b.lines) {
        const x = byItem.get(l.itemId);
        if (!x) throw conflict('not_on_menu', 'An item is not on this menu');
        if (x.max_preorders !== null && Number(x.ordered ?? 0) + l.quantity > x.max_preorders)
          throw conflict('sold_out', 'An item has no pre-orders left');
      }
      const res = await this.canteen.sell(ctx, trx, {
        branchId: m.branch_id,
        counter: 'Pre-order',
        studentId: h.kind === 'student' ? h.id : null,
        staffId: h.kind === 'staff' ? h.id : null,
        payMethod: b.payMethod,
        lines: b.lines,
        idempotencyKey: b.idempotencyKey,
        saleDate: m.menu_date,
        preorder: true,
      });
      const p = await trx
        .insertInto('app.canteen_preorder')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          menu_id: m.id,
          sale_id: res.sale.id,
          student_id: h.kind === 'student' ? h.id : null,
          staff_id: h.kind === 'staff' ? h.id : null,
          placed_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return {
        preorderId: p.id,
        saleId: res.sale.id,
        replayed: false,
        balanceMinor: res.balanceMinor,
      };
    });
    this.fees.kick(requireTenant(ctx).tenantId);
    return r;
  }

  /** Cancels a pre-order before the cut-off (the office may cancel later); the money goes back. */
  @Post('preorders/:preorderId/cancel')
  // The family (canteen.order) or the office (canteen.manage): checked on the holder below.
  @RequirePermission(C.VIEW)
  @HttpCode(200)
  async cancel(@Param('preorderId') id: string, @Ctx() ctx: RequestContext) {
    const preorderId = parse(uuid, id);
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const p = await this.preorderRow(trx, preorderId);
      const h = await this.canteen.holder(
        ctx,
        trx,
        { studentId: p.student_id, staffId: p.staff_id },
        [C.ORDER, C.MANAGE],
      );
      if (p.status !== 'placed') throw conflict('not_placed', `This pre-order is ${p.status}`);
      const open = preorderOpen(
        { preorderCutoffAt: p.preorder_cutoff_at, closedAt: p.closed_at },
        new Date(),
      );
      if (!open && !this.authz.can(ctx, C.MANAGE, { branchId: p.branch_id }))
        throw conflict('preorders_closed', 'It is past the cut-off; ask the canteen office');
      const sale = await this.sale(ctx, trx, p.sale_id, null);
      const r = await this.money.reverseSale(trx, sale, {
        memo: 'Pre-order cancelled',
        occurredOn: localDate(new Date(), t.timezone),
        userId: requireSession(ctx).userId,
      });
      await trx
        .updateTable('app.canteen_preorder')
        .set({ status: 'cancelled', closed_at: new Date() })
        .where('id', '=', p.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'canteen.preorder_cancelled',
        { type: 'canteen_preorder', id: p.id },
        {
          holder: h.kind,
          afterCutoff: !open,
        },
      );
      return { ok: true, balanceMinor: r.balanceMinor };
    });
  }

  /** The counter hands a pre-order over. */
  @Post('preorders/:preorderId/collect')
  @RequirePermission(C.SELL)
  @HttpCode(200)
  async collect(@Param('preorderId') id: string, @Ctx() ctx: RequestContext) {
    const preorderId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const p = await this.preorderRow(trx, preorderId);
      this.authz.authorize(ctx, C.SELL, { branchId: p.branch_id });
      if (p.status !== 'placed') throw conflict('not_placed', `This pre-order is ${p.status}`);
      await trx
        .updateTable('app.canteen_preorder')
        .set({ status: 'collected', collected_at: new Date() })
        .where('id', '=', p.id)
        .execute();
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- helpers

  private async preorderRow(trx: TenantTrx, id: string) {
    const p = await trx
      .selectFrom('app.canteen_preorder as p')
      .innerJoin('app.canteen_menu as m', 'm.id', 'p.menu_id')
      .selectAll('p')
      .select(['m.branch_id', 'm.preorder_cutoff_at', 'm.closed_at as menu_closed_at'])
      .where('p.id', '=', id)
      .forUpdate('p')
      .executeTakeFirst();
    if (!p) throw notFound('Pre-order');
    return { ...p, closed_at: p.menu_closed_at };
  }

  private async sale(ctx: RequestContext, trx: TenantTrx, id: string, perms: string[] | null) {
    const s = (await trx
      .selectFrom('app.canteen_sale')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()) as SaleRow | undefined;
    if (!s) throw notFound('Sale');
    if (perms && !perms.some((p) => this.authz.can(ctx, p, { branchId: s.branch_id })))
      throw forbidden();
    return s;
  }

  /** Canteen top-ups use the organisation's own gateway only (stored value, ADR 0016 section 4). */
  private async pickAccount(trx: TenantTrx, branchId: string | null) {
    const rows = (await trx
      .selectFrom('app.gateway_account')
      .selectAll()
      .where('status', '=', 'active')
      .where('mode', '=', 'own')
      .execute()) as GatewayAccountRow[];
    const usable = rows.filter(
      (a) =>
        a.provider !== 'simulated' || this.env.APP_ENV === 'local' || this.env.APP_ENV === 'dev',
    );
    const rank = (a: GatewayAccountRow) =>
      a.branch_id === branchId && branchId ? 0 : a.branch_id === null ? 1 : 9;
    return usable.filter((a) => rank(a) < 9).sort((x, y) => rank(x) - rank(y))[0] ?? null;
  }

  /** The counter's view of a person. */
  private async person(trx: TenantTrx, h: HolderInfo, today: string, withPhoto: boolean) {
    const w = await this.money.wallet(trx, h.holder);
    const pre = await trx
      .selectFrom('app.canteen_preorder as p')
      .innerJoin('app.canteen_menu as m', 'm.id', 'p.menu_id')
      .innerJoin('app.canteen_sale_line as l', 'l.sale_id', 'p.sale_id')
      .select(['p.id', 'm.slot', 'l.name', 'l.quantity'])
      .where(h.kind === 'student' ? 'p.student_id' : 'p.staff_id', '=', h.id)
      .where('m.menu_date', '=', today)
      .where('p.status', '=', 'placed')
      .execute();
    const orders = new Map<string, { id: string; slot: string; lines: string[] }>();
    for (const r of pre) {
      const o = orders.get(r.id) ?? { id: r.id, slot: r.slot, lines: [] };
      o.lines.push(`${r.quantity} x ${r.name}`);
      orders.set(r.id, o);
    }
    let photoUrl: string | null = null;
    if (withPhoto && h.kind === 'student') {
      const d = await trx
        .selectFrom('app.document')
        .select('file_key')
        .where('student_id', '=', h.id)
        .where('category', '=', 'photo')
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      if (d)
        photoUrl = await this.storage.signedUrl(d.file_key, {
          expiresInSeconds: PHOTO_SECONDS,
          filename: 'photo',
        });
    }
    return {
      kind: h.kind,
      id: h.id,
      name: h.name,
      code: h.code,
      branchId: h.branchId,
      allergies: h.allergies,
      diets: h.diets,
      photoUrl,
      wallet: w ? walletView(w) : null,
      spentTodayMinor: w ? await this.canteen.spentOn(trx, w.id, today) : 0,
      preorders: [...orders.values()],
    };
  }

  /** A holder's wallet, recent entries, purchases and upcoming pre-orders. */
  private async account(trx: TenantTrx, h: HolderInfo, today: string, ctx: RequestContext) {
    const w = await this.money.wallet(trx, h.holder);
    const entries = w
      ? await trx
          .selectFrom('app.canteen_wallet_entry')
          .select(['id', 'kind', 'amount_minor', 'offline', 'sale_id', 'at'])
          .where('wallet_id', '=', w.id)
          .orderBy('at', 'desc')
          .limit(50)
          .execute()
      : [];
    const col = h.kind === 'student' ? 'student_id' : 'staff_id';
    const sales = await trx
      .selectFrom('app.canteen_sale')
      .selectAll()
      .where(col, '=', h.id)
      .orderBy('sold_at', 'desc')
      .limit(30)
      .execute();
    const lines = sales.length
      ? await trx
          .selectFrom('app.canteen_sale_line')
          .select(['sale_id', 'name', 'quantity', 'amount_minor'])
          .where(
            'sale_id',
            'in',
            sales.map((s) => s.id),
          )
          .execute()
      : [];
    const pre = await trx
      .selectFrom('app.canteen_preorder as p')
      .innerJoin('app.canteen_menu as m', 'm.id', 'p.menu_id')
      .select([
        'p.id',
        'p.status',
        'p.sale_id',
        'm.menu_date',
        'm.slot',
        'm.preorder_cutoff_at',
        'm.closed_at',
      ])
      .where(`p.${col}`, '=', h.id)
      .where('m.menu_date', '>=', today)
      .orderBy('m.menu_date')
      .execute();
    const now = new Date();
    return {
      kind: h.kind,
      id: h.id,
      name: h.name,
      branchId: h.branchId,
      allergies: h.allergies,
      diets: h.diets,
      canPay: this.authz.can(ctx, C.PAY, h.target),
      canOrder: this.authz.can(ctx, C.ORDER, h.target),
      wallet: w ? walletView(w) : null,
      spentTodayMinor: w ? await this.canteen.spentOn(trx, w.id, today) : 0,
      entries: entries.map((e) => ({
        id: e.id,
        kind: e.kind,
        amountMinor: n(e.amount_minor),
        offline: e.offline,
        saleId: e.sale_id,
        at: e.at.toISOString(),
      })),
      purchases: sales.map((s) => ({
        ...saleView(s as SaleRow),
        lines: lines
          .filter((l) => l.sale_id === s.id)
          .map((l) => ({ name: l.name, quantity: l.quantity, amountMinor: n(l.amount_minor) })),
      })),
      preorders: pre.map((p) => ({
        id: p.id,
        status: p.status,
        saleId: p.sale_id,
        date: p.menu_date,
        slot: p.slot,
        cancellable:
          p.status === 'placed' &&
          preorderOpen({ preorderCutoffAt: p.preorder_cutoff_at, closedAt: p.closed_at }, now),
      })),
    };
  }
}
