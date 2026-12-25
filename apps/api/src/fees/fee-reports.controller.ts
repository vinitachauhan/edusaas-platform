import { Body, Controller, Get, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { addDays, daysBetween, minorDigits } from '@edusaas/domain';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, forbidden } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { FeeEventsService } from './fee-events.service';
import { major, sendTable, tableFormat, tenantOf } from './fee-common';
import { FeesClockService } from './fees-clock.service';
import { FeesService, n, owed, P } from './fees.service';

const MAX_DAYS = 400;

/**
 * Fee reports (ADR 0010 §10): daily collection, dues by class, defaulters and
 * concessions, as JSON or CSV/xlsx; plus "send reminders now". Rows are limited to the
 * classes the caller can see with fees.reports.view. Bypass and platform payments
 * appear in the same rows, told apart only by the mode column.
 */
@Controller('v1/fees')
export class FeeReportsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly fees: FeesService,
    private readonly events: FeeEventsService,
    private readonly clock: FeesClockService,
  ) {}

  /** Group ids (with descendants) the report covers, or null for everyone. */
  private scope(ctx: RequestContext, tree: GroupTree, groupId?: string) {
    const v = this.people.visibility(ctx, tree, P.REPORTS);
    let ids: string[] | null = v.all ? null : v.groupIds;
    if (groupId) {
      const sub = [groupId, ...tree.descendants(groupId)];
      ids = ids ? sub.filter((g) => ids!.includes(g)) : sub;
    }
    return ids;
  }

  private range(from: string | undefined, to: string | undefined, today: string) {
    const t = to ?? today;
    const f = from ?? t;
    if (f > t) throw badRequest('bad_range', 'The start date is after the end date');
    if (daysBetween(f, t) > MAX_DAYS)
      throw badRequest('range_too_long', `At most ${MAX_DAYS} days`);
    return { from: f, to: t };
  }

  // ---------------------------------------------------------------- collection

  @Get('reports/collection')
  @RequirePermission(P.REPORTS)
  async collection(
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const f = parse(
      z.object({
        from: isoDate.optional(),
        to: isoDate.optional(),
        groupId: uuid.optional(),
        format: tableFormat,
      }),
      q,
    );
    const t = tenantOf(ctx);
    const r = this.range(f.from, f.to, this.fees.today(t.timezone));
    const data = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const groups = this.scope(ctx, tree, f.groupId);
      if (groups && !groups.length) return { payments: [], refunds: [] };
      let pq = trx
        .selectFrom('app.fee_payment as p')
        .innerJoin('app.student as s', 's.id', 'p.student_id')
        .select([
          'p.id',
          'p.receipt_no',
          'p.paid_on',
          'p.amount_minor',
          'p.method',
          'p.mode',
          'p.source',
          'p.status',
          'p.reference',
          'p.refunded_minor',
          's.full_name',
          's.admission_no',
          's.group_id',
        ])
        .where('p.paid_on', '>=', r.from)
        .where('p.paid_on', '<=', r.to);
      if (groups) pq = pq.where('s.group_id', 'in', groups);
      const payments = await pq.orderBy('p.paid_on').orderBy('p.receipt_no').execute();
      let rq = trx
        .selectFrom('app.fee_refund as f')
        .innerJoin('app.fee_payment as p', 'p.id', 'f.payment_id')
        .innerJoin('app.student as s', 's.id', 'p.student_id')
        .select([
          'f.id',
          'f.amount_minor',
          'f.status',
          'f.method',
          'f.created_at',
          'p.receipt_no',
          'p.mode',
          's.full_name',
          's.group_id',
        ])
        .where('f.status', '<>', 'failed')
        .where('f.created_at', '>=', new Date(`${r.from}T00:00:00Z`))
        .where('f.created_at', '<', new Date(`${addDays(r.to, 1)}T00:00:00Z`));
      if (groups) rq = rq.where('s.group_id', 'in', groups);
      const refunds = await rq.orderBy('f.created_at').execute();
      return { payments, refunds, tree };
    });
    const tree = 'tree' in data ? data.tree : null;
    const ok = data.payments.filter((p) => p.status === 'succeeded');
    const sum = (k: (p: (typeof ok)[number]) => string) => {
      const m: Record<string, number> = {};
      for (const p of ok) m[k(p)] = (m[k(p)] ?? 0) + n(p.amount_minor);
      return m;
    };
    const totals = {
      collectedMinor: ok.reduce((s, p) => s + n(p.amount_minor), 0),
      refundedMinor: data.refunds.reduce((s, x) => s + n(x.amount_minor), 0),
      bouncedMinor: data.payments
        .filter((p) => p.status === 'bounced')
        .reduce((s, p) => s + n(p.amount_minor), 0),
      byMethod: sum((p) => p.method),
      byMode: sum((p) => p.mode),
      byDay: sum((p) => p.paid_on),
    };
    const rows = data.payments.map((p) => ({
      id: p.id,
      receiptNo: p.receipt_no,
      paidOn: p.paid_on,
      studentName: p.full_name,
      admissionNo: p.admission_no,
      groupName: tree?.displayName(p.group_id) ?? '',
      amountMinor: n(p.amount_minor),
      method: p.method,
      mode: p.mode,
      source: p.source,
      status: p.status,
      reference: p.reference,
      refundedMinor: n(p.refunded_minor),
    }));
    if (f.format !== 'json') {
      const d = minorDigits(t.currency);
      sendTable(res, `collection-${r.from}-${r.to}`, f.format, [
        [
          'Receipt',
          'Date',
          'Student',
          'Admission no.',
          'Class',
          'Amount',
          'Method',
          'Mode',
          'Status',
          'Refunded',
          'Reference',
        ],
        ...rows.map((x) => [
          x.receiptNo,
          x.paidOn,
          x.studentName,
          x.admissionNo ?? '',
          x.groupName,
          major(x.amountMinor, d),
          x.method,
          x.mode,
          x.status,
          major(x.refundedMinor, d),
          x.reference ?? '',
        ]),
      ]);
      return;
    }
    return {
      from: r.from,
      to: r.to,
      currency: t.currency,
      totals,
      payments: rows,
      refunds: data.refunds.map((x) => ({
        id: x.id,
        receiptNo: x.receipt_no,
        studentName: x.full_name,
        amountMinor: n(x.amount_minor),
        status: x.status,
        method: x.method,
        mode: x.mode,
        createdAt: x.created_at,
      })),
    };
  }

  // ---------------------------------------------------------------- dues and defaulters

  private async openInvoices(trx: TenantTrx, groups: string[] | null) {
    let q = trx
      .selectFrom('app.fee_invoice as i')
      .innerJoin('app.student as s', 's.id', 'i.student_id')
      .selectAll('i')
      .select(['s.full_name', 's.admission_no', 's.group_id', 's.status as student_status'])
      .where('i.status', '<>', 'cancelled');
    if (groups) q = q.where('s.group_id', 'in', groups);
    return q.execute();
  }

  @Get('reports/dues')
  @RequirePermission(P.REPORTS)
  async dues(
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const f = parse(z.object({ groupId: uuid.optional(), format: tableFormat }), q);
    const t = tenantOf(ctx);
    const today = this.fees.today(t.timezone);
    const { rows, tree } = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const groups = this.scope(ctx, tree, f.groupId);
      return { rows: groups && !groups.length ? [] : await this.openInvoices(trx, groups), tree };
    });
    const by = new Map<
      string,
      {
        groupId: string;
        students: Set<string>;
        billed: number;
        concession: number;
        collected: number;
        outstanding: number;
        overdue: number;
      }
    >();
    for (const i of rows) {
      const g = by.get(i.group_id) ?? {
        groupId: i.group_id,
        students: new Set(),
        billed: 0,
        concession: 0,
        collected: 0,
        outstanding: 0,
        overdue: 0,
      };
      const o = owed(i);
      g.students.add(i.student_id);
      g.billed += n(i.gross_minor) + n(i.fine_minor) - n(i.fine_waived_minor);
      g.concession += n(i.concession_minor);
      g.collected += n(i.paid_principal_minor) + n(i.paid_fine_minor);
      g.outstanding += o.principal + o.fine;
      if (i.due_on < today) g.overdue += o.principal + o.fine;
      by.set(i.group_id, g);
    }
    const classes = [...by.values()]
      .map((g) => ({
        groupId: g.groupId,
        groupName: tree.displayName(g.groupId),
        students: g.students.size,
        billedMinor: g.billed,
        concessionMinor: g.concession,
        collectedMinor: g.collected,
        outstandingMinor: g.outstanding,
        overdueMinor: g.overdue,
      }))
      .sort((a, b) => a.groupName.localeCompare(b.groupName));
    if (f.format !== 'json') {
      const d = minorDigits(t.currency);
      sendTable(res, `dues-${today}`, f.format, [
        ['Class', 'Students', 'Billed', 'Concessions', 'Collected', 'Outstanding', 'Overdue'],
        ...classes.map((c) => [
          c.groupName,
          c.students,
          major(c.billedMinor, d),
          major(c.concessionMinor, d),
          major(c.collectedMinor, d),
          major(c.outstandingMinor, d),
          major(c.overdueMinor, d),
        ]),
      ]);
      return;
    }
    const total = (k: keyof (typeof classes)[number]) =>
      classes.reduce((s, c) => s + (c[k] as number), 0);
    return {
      asOf: today,
      currency: t.currency,
      classes,
      totals: {
        billedMinor: total('billedMinor'),
        concessionMinor: total('concessionMinor'),
        collectedMinor: total('collectedMinor'),
        outstandingMinor: total('outstandingMinor'),
        overdueMinor: total('overdueMinor'),
      },
    };
  }

  @Get('reports/defaulters')
  @RequirePermission(P.REPORTS)
  async defaulters(
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const f = parse(
      z.object({
        groupId: uuid.optional(),
        minDays: z.coerce.number().int().min(1).max(365).default(1),
        minAmountMinor: z.coerce.number().int().min(0).default(0),
        format: tableFormat,
      }),
      q,
    );
    const t = tenantOf(ctx);
    const today = this.fees.today(t.timezone);
    const { rows, tree, phones } = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const groups = this.scope(ctx, tree, f.groupId);
      const rows =
        groups && !groups.length
          ? []
          : (await this.openInvoices(trx, groups)).filter(
              (i) => i.status === 'open' || i.status === 'partly_paid',
            );
      const ids = [...new Set(rows.map((r) => r.student_id))];
      const phones = new Map<string, string>();
      for (let k = 0; k < ids.length; k += 1000) {
        const g = await trx
          .selectFrom('app.student_guardian as sg')
          .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
          .select(['sg.student_id', 'g.full_name', 'g.phone'])
          .where('sg.student_id', 'in', ids.slice(k, k + 1000))
          .where('g.phone', 'is not', null)
          .execute();
        for (const x of g)
          if (!phones.has(x.student_id)) phones.set(x.student_id, `${x.full_name} ${x.phone}`);
      }
      return { rows, tree, phones };
    });
    const by = new Map<
      string,
      {
        id: string;
        name: string;
        admissionNo: string | null;
        groupId: string;
        overdue: number;
        oldest: string;
        invoices: number;
      }
    >();
    for (const i of rows) {
      if (daysBetween(i.due_on, today) < f.minDays) continue;
      const o = owed(i);
      if (o.principal + o.fine <= 0) continue;
      const s = by.get(i.student_id) ?? {
        id: i.student_id,
        name: i.full_name,
        admissionNo: i.admission_no,
        groupId: i.group_id,
        overdue: 0,
        oldest: i.due_on,
        invoices: 0,
      };
      s.overdue += o.principal + o.fine;
      s.invoices++;
      if (i.due_on < s.oldest) s.oldest = i.due_on;
      by.set(i.student_id, s);
    }
    const list = [...by.values()]
      .filter((s) => s.overdue >= f.minAmountMinor)
      .map((s) => ({
        studentId: s.id,
        studentName: s.name,
        admissionNo: s.admissionNo,
        groupName: tree.displayName(s.groupId),
        overdueMinor: s.overdue,
        invoices: s.invoices,
        oldestDueOn: s.oldest,
        daysOverdue: daysBetween(s.oldest, today),
        contact: phones.get(s.id) ?? null,
      }))
      .sort((a, b) => b.daysOverdue - a.daysOverdue || b.overdueMinor - a.overdueMinor);
    if (f.format !== 'json') {
      const d = minorDigits(t.currency);
      sendTable(res, `defaulters-${today}`, f.format, [
        [
          'Student',
          'Admission no.',
          'Class',
          'Overdue',
          'Invoices',
          'Oldest due',
          'Days overdue',
          'Guardian',
        ],
        ...list.map((s) => [
          s.studentName,
          s.admissionNo ?? '',
          s.groupName,
          major(s.overdueMinor, d),
          s.invoices,
          s.oldestDueOn,
          s.daysOverdue,
          s.contact ?? '',
        ]),
      ]);
      return;
    }
    return {
      asOf: today,
      currency: t.currency,
      defaulters: list,
      canRemind: this.authz.holdsAnywhere(ctx, P.COLLECT),
    };
  }

  @Get('reports/concessions')
  @RequirePermission(P.REPORTS)
  async concessions(
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const f = parse(z.object({ groupId: uuid.optional(), format: tableFormat }), q);
    const t = tenantOf(ctx);
    const { lines, tree, types } = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const groups = this.scope(ctx, tree, f.groupId);
      if (groups && !groups.length)
        return {
          lines: [],
          tree,
          types: new Map<string, { name: string; scholarship: boolean }>(),
        };
      let lq = trx
        .selectFrom('app.fee_invoice_line as l')
        .innerJoin('app.fee_invoice as i', 'i.id', 'l.invoice_id')
        .innerJoin('app.student as s', 's.id', 'i.student_id')
        .select(['l.concession_parts', 'i.student_id', 's.full_name', 's.group_id'])
        .where('i.status', '<>', 'cancelled')
        .where('l.concession_minor', '>', '0');
      if (groups) lq = lq.where('s.group_id', 'in', groups);
      const rows = await trx
        .selectFrom('app.concession_type')
        .select(['id', 'name', 'is_scholarship'])
        .execute();
      return {
        lines: await lq.execute(),
        tree,
        types: new Map(rows.map((r) => [r.id, { name: r.name, scholarship: r.is_scholarship }])),
      };
    });
    const by = new Map<
      string,
      { studentId: string; studentName: string; groupId: string; typeId: string; amount: number }
    >();
    for (const l of lines)
      for (const p of l.concession_parts) {
        const k = `${l.student_id}:${p.concessionId}`;
        const e = by.get(k) ?? {
          studentId: l.student_id,
          studentName: l.full_name,
          groupId: l.group_id,
          typeId: p.concessionId,
          amount: 0,
        };
        e.amount += p.amountMinor;
        by.set(k, e);
      }
    const list = [...by.values()]
      .map((e) => ({
        studentId: e.studentId,
        studentName: e.studentName,
        groupName: tree.displayName(e.groupId),
        typeName: types.get(e.typeId)?.name ?? '-',
        isScholarship: types.get(e.typeId)?.scholarship ?? false,
        amountMinor: e.amount,
      }))
      .sort(
        (a, b) =>
          a.groupName.localeCompare(b.groupName) || a.studentName.localeCompare(b.studentName),
      );
    if (f.format !== 'json') {
      const d = minorDigits(t.currency);
      sendTable(res, 'concessions', f.format, [
        ['Student', 'Class', 'Concession', 'Scholarship', 'Amount'],
        ...list.map((x) => [
          x.studentName,
          x.groupName,
          x.typeName,
          x.isScholarship ? 'Yes' : 'No',
          major(x.amountMinor, d),
        ]),
      ]);
      return;
    }
    return {
      currency: t.currency,
      concessions: list,
      totalMinor: list.reduce((s, x) => s + x.amountMinor, 0),
    };
  }

  // ---------------------------------------------------------------- reminders

  /** Reminds the guardians of overdue students now (once per invoice per day). */
  @Post('reminders')
  @RequirePermission(P.COLLECT)
  async remind(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ studentIds: z.array(uuid).min(1).max(2000) }), body);
    const tenantId = requireTenant(ctx).tenantId;
    const queued = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const students = await trx
        .selectFrom('app.student')
        .select(['id', 'group_id'])
        .where('id', 'in', b.studentIds)
        .execute();
      const allowed = students
        .filter((s) =>
          this.authz.can(ctx, P.COLLECT, { ...tree.target(s.group_id), studentId: s.id }),
        )
        .map((s) => s.id);
      if (!allowed.length) throw forbidden();
      const t = await this.events.tenant(trx, tenantId);
      const n = await this.clock.sendReminders(trx, t, this.fees.today(t.timezone), {
        studentIds: allowed,
      });
      await this.fees.record(
        trx,
        ctx,
        'fees.reminders_sent',
        { type: 'tenant', id: tenantId },
        { students: allowed.length, notifications: n },
      );
      return n;
    });
    this.fees.kick(tenantId);
    return { queued };
  }
}
