import { Body, Controller, Get, Inject, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { renderReceipt } from '@edusaas/data-jobs';
import { MANUAL_METHODS } from '@edusaas/domain';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { FeatureFlags } from '../flags/feature-flags.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { groupTarget, idemKey, minor, minorOrZero, tenantOf } from './fee-common';
import {
  formatMoney,
  FeesService,
  type GatewayAccountRow,
  n,
  owed,
  P,
  PLATFORM_FLAG,
} from './fees.service';

const METHOD_LABEL: Record<string, string> = {
  cash: 'Cash',
  cheque: 'Cheque',
  bank_transfer: 'Bank transfer',
  upi: 'UPI',
  card: 'Card',
  online: 'Online',
};

/**
 * Fee collection (ADR 0010 §3–4, §9): a student's dues and payments, manual payments by
 * the Accountant, receipts, refunds, cheque bounces, fine waivers, one-off charges,
 * family self-service checkout, and withholding results for overdue fees.
 */
@Controller('v1')
export class FeeCollectionController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly fees: FeesService,
    private readonly flags: FeatureFlags,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  /** Everything about one student's fees; `staff` adds what staff may do next. */
  private async summary(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    studentId: string,
    staff: boolean,
  ) {
    const s = await trx
      .selectFrom('app.student')
      .select(['id', 'full_name', 'admission_no', 'group_id', 'branch_id', 'status'])
      .where('id', '=', studentId)
      .executeTakeFirstOrThrow();
    const tz = requireTenant(ctx).timezone;
    const today = this.fees.today(tz);
    const invoices = await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('student_id', '=', studentId)
      .orderBy('due_on')
      .orderBy('created_at')
      .execute();
    const rules = await this.fees.fineRules(trx, [
      ...new Set(invoices.map((i) => i.structure_id).filter((x): x is string => !!x)),
    ]);
    const payments = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('student_id', '=', studentId)
      .orderBy('created_at', 'desc')
      .execute();
    const refunds = payments.length
      ? await trx
          .selectFrom('app.fee_refund')
          .selectAll()
          .where(
            'payment_id',
            'in',
            payments.map((p) => p.id),
          )
          .orderBy('created_at')
          .execute()
      : [];
    const target = { ...tree.target(s.group_id), studentId: s.id };
    let dueNow = 0;
    let overdue = 0;
    const inv = invoices.map((i) => {
      const o = owed(i);
      const live = i.status === 'open' || i.status === 'partly_paid';
      const pending =
        live && i.structure_id ? this.fees.pendingFine(i, rules.get(i.structure_id), today) : 0;
      const total = live ? o.principal + o.fine + pending : 0;
      dueNow += total;
      if (live && i.due_on < today) overdue += total;
      return {
        id: i.id,
        title: i.title,
        dueOn: i.due_on,
        currency: i.currency,
        grossMinor: n(i.gross_minor),
        concessionMinor: n(i.concession_minor),
        fineMinor: n(i.fine_minor) - n(i.fine_waived_minor) + pending,
        paidMinor: n(i.paid_principal_minor) + n(i.paid_fine_minor),
        outstandingMinor: total,
        status: i.status,
        overdue: live && i.due_on < today,
        cancelReason: i.cancel_reason,
      };
    });
    const advance = payments
      .filter((p) => p.status === 'succeeded')
      .reduce((t, p) => t + n(p.advance_minor) - n(p.advance_used_minor), 0);
    return {
      student: {
        id: s.id,
        name: s.full_name,
        admissionNo: s.admission_no,
        groupName: tree.displayName(s.group_id),
        status: s.status,
      },
      currency: requireTenant(ctx).currency,
      today,
      totals: { outstandingMinor: dueNow, overdueMinor: overdue, advanceMinor: advance },
      invoices: inv,
      payments: payments.map((p) => ({
        id: p.id,
        receiptNo: p.receipt_no,
        paidOn: p.paid_on,
        amountMinor: n(p.amount_minor),
        method: p.method,
        mode: p.mode,
        source: p.source,
        reference: staff ? p.reference : null,
        status: p.status,
        refundedMinor: n(p.refunded_minor),
        advanceMinor: n(p.advance_minor),
        refunds: refunds
          .filter((r) => r.payment_id === p.id)
          .map((r) => ({
            id: r.id,
            amountMinor: n(r.amount_minor),
            status: r.status,
            method: r.method,
            reason: staff ? r.reason : null,
            createdAt: r.created_at,
          })),
        online: !!p.gateway_account_id,
      })),
      can: staff
        ? {
            collect: this.authz.can(ctx, P.COLLECT, target),
            refund: this.authz.can(ctx, P.REFUND, target),
            manage: this.authz.can(ctx, P.STRUCTURE, target),
            concession:
              this.authz.can(ctx, P.COLLECT, target) || this.authz.can(ctx, P.STRUCTURE, target),
          }
        : { pay: this.authz.can(ctx, P.PAY, target) },
    };
  }

  @Get('fees/students/:studentId')
  @RequirePermission(P.VIEW)
  async student(@Param('studentId') id: string, @Ctx() ctx: RequestContext) {
    const studentId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const { tree } = await this.people.student(ctx, trx, studentId, P.VIEW);
      return this.summary(ctx, trx, tree, studentId, true);
    });
  }

  @Post('fees/students/:studentId/payments')
  @RequirePermission(P.COLLECT)
  async collect(@Param('studentId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const studentId = parse(uuid, id);
    const b = parse(
      z.object({
        amountMinor: minor,
        method: z.enum(MANUAL_METHODS),
        paidOn: isoDate.optional(),
        reference: optText(120),
        note: optText(300),
        invoiceIds: z.array(uuid).max(50).optional(),
        idempotencyKey: idemKey,
      }),
      body,
    );
    const t = tenantOf(ctx);
    const today = this.fees.today(t.timezone);
    if (b.paidOn && b.paidOn > today)
      throw new AppError(400, 'future_date', 'The payment date cannot be in the future');
    if ((b.method === 'cheque' || b.method === 'bank_transfer') && !b.reference)
      throw new AppError(400, 'reference_required', 'Enter the cheque or transfer reference');
    const result = await this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, studentId, P.COLLECT);
      const { payment, created } = await this.fees.recordPayment(trx, {
        tenantId: t.tenantId,
        tenantName: t.name,
        country: t.country,
        studentId,
        amountMinor: b.amountMinor,
        currency: t.currency,
        mode: 'bypass',
        method: b.method,
        source: 'manual',
        invoiceIds: b.invoiceIds ?? null,
        paidOn: b.paidOn ?? today,
        reference: b.reference || null,
        note: b.note || null,
        idempotencyKey: `manual:${t.tenantId}:${b.idempotencyKey}`,
        userId: t.userId,
      });
      if (created)
        await this.fees.record(
          trx,
          ctx,
          'fees.payment_recorded',
          { type: 'fee_payment', id: payment.id },
          {
            studentId,
            amountMinor: b.amountMinor,
            method: b.method,
            receiptNo: payment.receipt_no,
          },
        );
      return {
        paymentId: payment.id,
        receiptNo: payment.receipt_no,
        advanceMinor: n(payment.advance_minor),
        duplicate: !created,
      };
    });
    this.fees.kick(t.tenantId);
    return result;
  }

  private async payment(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const p = await trx
      .selectFrom('app.fee_payment')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!p) throw notFound('Payment');
    const { tree, student } = await this.people.student(ctx, trx, p.student_id, permission);
    return { p, tree, student };
  }

  @Get('fees/payments/:paymentId/receipt')
  @RequirePermission(P.VIEW)
  async receipt(@Param('paymentId') id: string, @Ctx() ctx: RequestContext, @Res() res: Response) {
    const pid = parse(uuid, id);
    const t = tenantOf(ctx);
    const pdf = await this.db.run(ctx, async (trx) => {
      const { p, tree, student } = await this.payment(ctx, trx, pid, P.VIEW);
      const allocs = await trx
        .selectFrom('app.fee_allocation as a')
        .innerJoin('app.fee_invoice as i', 'i.id', 'a.invoice_id')
        .select(['i.title', 'i.due_on', 'a.invoice_id'])
        .select((eb) => [
          eb.fn.sum<string>('a.principal_minor').as('principal'),
          eb.fn.sum<string>('a.fine_minor').as('fine'),
        ])
        .where('a.payment_id', '=', p.id)
        .where('a.kind', 'in', ['payment', 'advance'])
        .groupBy(['i.title', 'i.due_on', 'a.invoice_id'])
        .orderBy('i.due_on')
        .execute();
      const by = p.received_by_user_id
        ? await trx
            .selectFrom('app.membership as m')
            .innerJoin('app.staff as st', 'st.membership_id', 'm.id')
            .select('st.full_name')
            .where('m.user_id', '=', p.received_by_user_id)
            .executeTakeFirst()
        : null;
      const money = (v: number) => formatMoney(v, p.currency);
      const lines = allocs.flatMap((a) => [
        ...(n(a.principal) ? [{ label: a.title, amount: money(n(a.principal)) }] : []),
        ...(n(a.fine) ? [{ label: `Late fine: ${a.title}`, amount: money(n(a.fine)) }] : []),
      ]);
      return renderReceipt({
        tenantName: t.name,
        receiptNo: p.receipt_no,
        paidOn: p.paid_on,
        student: {
          name: student.full_name,
          admissionNo: student.admission_no,
          groupName: tree.displayName(student.group_id),
        },
        method: METHOD_LABEL[p.method] ?? p.method,
        reference: p.reference ?? p.gateway_ref,
        lines,
        total: money(n(p.amount_minor)),
        advance: n(p.advance_minor) ? money(n(p.advance_minor)) : null,
        status:
          p.status === 'bounced'
            ? 'Bounced'
            : n(p.refunded_minor) >= n(p.amount_minor)
              ? 'Refunded'
              : n(p.refunded_minor)
                ? 'Part refunded'
                : null,
        issuedBy: by?.full_name ?? (p.source === 'manual' ? null : 'Online payment'),
      });
    });
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="receipt-${pid}.pdf"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.send(Buffer.from(pdf));
  }

  @Post('fees/payments/:paymentId/refunds')
  @RequirePermission(P.REFUND)
  async refund(@Param('paymentId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const pid = parse(uuid, id);
    const b = parse(
      z.object({
        amountMinor: minor,
        method: z.enum(['gateway', 'manual']),
        reason: text(300),
        reference: optText(120),
        idempotencyKey: idemKey,
      }),
      body,
    );
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      await this.payment(ctx, trx, pid, P.REFUND);
      const r = await this.fees.refund(trx, {
        tenantId: t.tenantId,
        paymentId: pid,
        amountMinor: b.amountMinor,
        method: b.method,
        reason: b.reason,
        reference: b.reference || null,
        idempotencyKey: `refund:${t.tenantId}:${b.idempotencyKey}`,
        userId: t.userId,
        today: this.fees.today(t.timezone),
      });
      await this.fees.record(
        trx,
        ctx,
        'fees.refunded',
        { type: 'fee_payment', id: pid },
        { refundId: r.id, amountMinor: b.amountMinor, method: b.method },
      );
      return { id: r.id, status: r.status, amountMinor: n(r.amount_minor) };
    });
  }

  @Post('fees/payments/:paymentId/bounce')
  @RequirePermission(P.COLLECT)
  async bounce(@Param('paymentId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const pid = parse(uuid, id);
    const b = parse(z.object({ chargeMinor: minorOrZero.default(0) }), body ?? {});
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      await this.payment(ctx, trx, pid, P.COLLECT);
      await this.fees.bounce(
        trx,
        {
          tenantId: t.tenantId,
          currency: t.currency,
          userId: t.userId,
          today: this.fees.today(t.timezone),
        },
        pid,
        b.chargeMinor,
      );
      await this.fees.record(
        trx,
        ctx,
        'fees.cheque_bounced',
        { type: 'fee_payment', id: pid },
        { chargeMinor: b.chargeMinor },
      );
      return { id: pid, status: 'bounced' };
    });
  }

  private async invoice(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const i = await trx
      .selectFrom('app.fee_invoice')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!i) throw notFound('Invoice');
    await this.people.student(ctx, trx, i.student_id, permission);
    return i;
  }

  @Post('fees/invoices/:feeInvoiceId/waive-fine')
  @RequirePermission(P.COLLECT)
  async waive(
    @Param('feeInvoiceId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const iid = parse(uuid, id);
    const b = parse(z.object({ amountMinor: minor, reason: text(300) }), body);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      await this.invoice(ctx, trx, iid, P.COLLECT);
      await this.fees.waiveFine(
        trx,
        t.tenantId,
        iid,
        b.amountMinor,
        t.userId,
        this.fees.today(t.timezone),
      );
      await this.fees.record(trx, ctx, 'fees.fine_waived', { type: 'fee_invoice', id: iid }, b);
      return { id: iid, waivedMinor: b.amountMinor };
    });
  }

  @Post('fees/invoices/:feeInvoiceId/cancel')
  @RequirePermission(P.STRUCTURE)
  async cancel(
    @Param('feeInvoiceId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const iid = parse(uuid, id);
    const b = parse(z.object({ reason: text(300) }), body);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      await this.invoice(ctx, trx, iid, P.STRUCTURE);
      await this.fees.cancelInvoice(
        trx,
        t.tenantId,
        iid,
        b.reason,
        t.userId,
        this.fees.today(t.timezone),
      );
      await this.fees.record(
        trx,
        ctx,
        'fees.invoice_cancelled',
        { type: 'fee_invoice', id: iid },
        b,
      );
      return { id: iid, status: 'cancelled' };
    });
  }

  /** A one-off charge on one student (a lost ID card, a trip). */
  @Post('fees/students/:studentId/invoices')
  @RequirePermission(P.STRUCTURE)
  async charge(@Param('studentId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const studentId = parse(uuid, id);
    const b = parse(
      z.object({ headId: uuid, title: text(120), amountMinor: minor, dueOn: isoDate }),
      body,
    );
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const { student } = await this.people.student(ctx, trx, studentId, P.STRUCTURE);
      const head = await trx
        .selectFrom('app.fee_head')
        .select(['id', 'name', 'archived_at'])
        .where('id', '=', b.headId)
        .executeTakeFirst();
      if (!head || head.archived_at) throw notFound('Fee head');
      const inv = await this.fees.addInvoice(
        trx,
        {
          tenantId: t.tenantId,
          currency: t.currency,
          userId: t.userId,
          today: this.fees.today(t.timezone),
        },
        {
          studentId,
          branchId: student.branch_id,
          headId: head.id,
          headName: head.name,
          title: b.title,
          amountMinor: b.amountMinor,
          dueOn: b.dueOn,
        },
      );
      await this.fees.record(
        trx,
        ctx,
        'fees.invoice_added',
        { type: 'student', id: studentId },
        { ...b, invoiceId: inv },
      );
      // An unused advance pays the new charge straight away.
      await this.fees.applyAdvance(
        trx,
        t.tenantId,
        studentId,
        t.userId,
        this.fees.today(t.timezone),
      );
      return { id: inv };
    });
  }

  @Post('fees/students/:studentId/apply-advance')
  @RequirePermission(P.COLLECT)
  async applyAdvance(@Param('studentId') id: string, @Ctx() ctx: RequestContext) {
    const studentId = parse(uuid, id);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, studentId, P.COLLECT);
      const used = await this.fees.applyAdvance(
        trx,
        t.tenantId,
        studentId,
        t.userId,
        this.fees.today(t.timezone),
      );
      if (used)
        await this.fees.record(
          trx,
          ctx,
          'fees.advance_applied',
          { type: 'student', id: studentId },
          { usedMinor: used },
        );
      return { usedMinor: used };
    });
  }

  // ---------------------------------------------------------------- families

  /** A parent's children, or a student's own fees. */
  @Get('fees/mine')
  @RequirePermission(P.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = requireMember(ctx).subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])];
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const out = [];
      for (const id of ids) {
        const s = await trx
          .selectFrom('app.student')
          .select(['id', 'group_id'])
          .where('id', '=', id)
          .executeTakeFirst();
        if (!s || !this.authz.can(ctx, P.VIEW, { ...tree.target(s.group_id), studentId: s.id }))
          continue;
        out.push(await this.summary(ctx, trx, tree, id, false));
      }
      return { students: out, online: await this.hasGateway(trx, requireTenant(ctx).tenantId) };
    });
  }

  private async pickAccount(trx: TenantTrx, tenantId: string, branchId: string | null) {
    const platform = await this.flags.isOn(tenantId, PLATFORM_FLAG);
    const rows = (await trx
      .selectFrom('app.gateway_account')
      .selectAll()
      .where('status', '=', 'active')
      .execute()) as GatewayAccountRow[];
    const usable = rows.filter(
      (a) =>
        (a.mode === 'own' || platform) &&
        (a.provider !== 'simulated' || this.env.APP_ENV === 'local' || this.env.APP_ENV === 'dev'),
    );
    // The branch's own account first, then an organisation-wide one; platform mode when enabled.
    const rank = (a: GatewayAccountRow) =>
      (a.branch_id === branchId ? 0 : a.branch_id === null ? 1 : 9) +
      (a.mode === 'platform' ? 0 : 0.5);
    return usable.filter((a) => rank(a) < 9).sort((x, y) => rank(x) - rank(y))[0] ?? null;
  }

  private async hasGateway(trx: TenantTrx, tenantId: string) {
    return (
      !!(await this.pickAccount(trx, tenantId, null)) ||
      !!(await trx
        .selectFrom('app.gateway_account')
        .select('id')
        .where('status', '=', 'active')
        .where('branch_id', 'is not', null)
        .executeTakeFirst())
    );
  }

  /** Starts an online payment for a child's dues; the gateway's hosted page takes over. */
  @Post('fees/checkouts')
  @RequirePermission(P.PAY)
  async checkout(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ studentId: uuid, invoiceIds: z.array(uuid).max(50).optional() }),
      body,
    );
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const { student } = await this.people.student(ctx, trx, b.studentId, P.PAY);
      const account = await this.pickAccount(trx, t.tenantId, student.branch_id);
      if (!account)
        throw conflict('no_gateway', 'Online payment is not set up; please pay at the fee counter');
      const invoices = await this.fees.openInvoices(trx, b.studentId, b.invoiceIds);
      if (!invoices.length) throw conflict('nothing_due', 'Nothing is due');
      const today = this.fees.today(t.timezone);
      const rules = await this.fees.fineRules(trx, [
        ...new Set(invoices.map((i) => i.structure_id).filter((x): x is string => !!x)),
      ]);
      const amount = invoices.reduce((s, i) => {
        const o = owed(i);
        return (
          s +
          o.principal +
          o.fine +
          (i.structure_id ? this.fees.pendingFine(i, rules.get(i.structure_id), today) : 0)
        );
      }, 0);
      if (amount <= 0) throw conflict('nothing_due', 'Nothing is due');
      const c = await trx
        .insertInto('app.fee_checkout')
        .values({
          tenant_id: t.tenantId,
          student_id: b.studentId,
          account_id: account.id,
          invoice_ids: invoices.map((i) => i.id),
          amount_minor: amount,
          currency: t.currency,
          created_by_user_id: t.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const web = this.env.WEB_APP_URL ?? this.env.CORS_ORIGINS.split(',')[0]!.trim();
      const link = await this.fees.gateway(account).createPaymentLink(this.fees.creds(account), {
        checkoutId: c.id,
        amountMinor: amount,
        platformFeeMinor:
          account.mode === 'platform'
            ? Math.round((amount * this.env.PLATFORM_FEE_BP) / 10_000)
            : 0,
        currency: t.currency,
        description: `${t.name}: fees for ${student.full_name}`.slice(0, 200),
        customer: { name: student.full_name, email: null, phone: null },
        returnUrl: `${web}/fees/mine`,
      });
      await trx
        .updateTable('app.fee_checkout')
        .set({ url: link.url, gateway_ref: link.ref })
        .where('id', '=', c.id)
        .execute();
      await this.fees.record(
        trx,
        ctx,
        'fees.checkout_created',
        { type: 'fee_checkout', id: c.id },
        { studentId: b.studentId, amountMinor: amount, accountId: account.id },
      );
      return { checkoutId: c.id, url: link.url, amountMinor: amount, currency: t.currency };
    });
  }

  @Get('fees/checkouts/:checkoutId')
  @RequirePermission(P.VIEW)
  async checkoutStatus(@Param('checkoutId') id: string, @Ctx() ctx: RequestContext) {
    const cid = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const c = await trx
        .selectFrom('app.fee_checkout')
        .selectAll()
        .where('id', '=', cid)
        .where('purpose', '=', 'fees')
        .executeTakeFirst();
      if (!c) throw notFound('Checkout');
      await this.people.student(ctx, trx, c.student_id!, P.VIEW);
      const p = c.payment_id
        ? await trx
            .selectFrom('app.fee_payment')
            .select(['id', 'receipt_no'])
            .where('id', '=', c.payment_id)
            .executeTakeFirst()
        : null;
      return {
        id: c.id,
        status: c.status,
        amountMinor: n(c.amount_minor),
        currency: c.currency,
        payment: p ? { id: p.id, receiptNo: p.receipt_no } : null,
      };
    });
  }

  // ---------------------------------------------------------------- results holds (§9)

  /**
   * "Withhold for overdue fees" holds every student of the set's class with an overdue
   * balance; "Release paid" lifts the fee holds of those who have since paid.
   */
  @Post('results/sets/:resultSetId/fee-holds')
  @RequirePermission(P.COLLECT)
  async feeHolds(
    @Param('resultSetId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const setId = parse(uuid, id);
    const b = parse(z.object({ action: z.enum(['withhold', 'release']) }), body);
    const t = tenantOf(ctx);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const set = await trx
        .selectFrom('app.result_set')
        .select(['id', 'group_id', 'status'])
        .where('id', '=', setId)
        .executeTakeFirst();
      if (!set) throw notFound('Result set');
      if (!this.authz.can(ctx, P.COLLECT, groupTarget(tree, set.group_id))) throw forbidden();
      const setting = await trx
        .selectFrom('app.result_setting')
        .select('hold_for_fee_dues')
        .executeTakeFirst();
      if (!setting?.hold_for_fee_dues)
        throw conflict(
          'fee_hold_off',
          'Holding results for fee dues is turned off in results settings',
        );
      const today = this.fees.today(t.timezone);
      const students = await trx
        .selectFrom('app.student')
        .select('id')
        .where('group_id', 'in', [set.group_id, ...tree.descendants(set.group_id)])
        .where('status', '=', 'active')
        .execute();
      const ids = students.map((s) => s.id);
      const overdue = new Set<string>();
      if (ids.length) {
        const rows = await trx
          .selectFrom('app.fee_invoice')
          .selectAll()
          .where('student_id', 'in', ids)
          .where('status', 'in', ['open', 'partly_paid'])
          .where('due_on', '<', today)
          .execute();
        for (const i of rows) {
          const o = owed(i);
          if (o.principal + o.fine > 0) overdue.add(i.student_id);
        }
      }
      let changed = 0;
      if (b.action === 'withhold' && overdue.size) {
        const r = await trx
          .insertInto('app.result_hold')
          .values(
            [...overdue].map((sid) => ({
              tenant_id: t.tenantId,
              result_set_id: set.id,
              student_id: sid,
              reason: 'fee_dues' as const,
              note: null,
              created_by_user_id: t.userId,
            })),
          )
          .onConflict((oc) => oc.columns(['tenant_id', 'result_set_id', 'student_id']).doNothing())
          .returning('student_id')
          .execute();
        changed = r.length;
      } else if (b.action === 'release') {
        let q = trx
          .deleteFrom('app.result_hold')
          .where('result_set_id', '=', set.id)
          .where('reason', '=', 'fee_dues');
        if (overdue.size) q = q.where('student_id', 'not in', [...overdue]);
        changed = Number((await q.executeTakeFirst()).numDeletedRows);
      }
      await this.fees.record(
        trx,
        ctx,
        b.action === 'withhold' ? 'results.withheld_for_fees' : 'results.released_paid',
        { type: 'result_set', id: set.id },
        { students: changed },
      );
      return { action: b.action, students: changed, overdue: overdue.size };
    });
  }
}
