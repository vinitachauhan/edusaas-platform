import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { addDays, localDate } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { FeesService } from '../fees/fees.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const L = { VIEW: 'library.view', MANAGE: 'library.manage' } as const;
const minor = z.number().int().min(0).max(1_000_000_000);
const accession = z.string().trim().min(1).max(40);

type Settings = {
  loanDays: number;
  maxLoans: number;
  finePerDayMinor: number;
  fineCapMinor: number | null;
};

/** Days between two ISO dates (b - a). */
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** The overdue fine for a loan returned on `on`: days late × rate, capped (ADR 0014 section 5). */
export function overdueFine(dueOn: string, on: string, s: Settings) {
  const late = Math.max(0, daysBetween(dueOn, on));
  const fine = late * s.finePerDayMinor;
  return {
    daysLate: late,
    fineMinor: s.fineCapMinor === null ? fine : Math.min(fine, s.fineCapMinor),
  };
}

type LoanRow = {
  id: string;
  copy_id: string;
  branch_id: string;
  student_id: string | null;
  staff_id: string | null;
  issued_at: Date;
  due_on: string;
  returned_at: Date | null;
  outcome: 'returned' | 'lost' | null;
  fine_minor: string;
  fine_status: string;
  fine_invoice_id: string | null;
  waive_reason: string | null;
};

const loanView = (
  l: LoanRow & { title?: string; accession_no?: string; borrower?: string | null },
  today: string,
) => ({
  id: l.id,
  copyId: l.copy_id,
  title: l.title ?? null,
  accessionNo: l.accession_no ?? null,
  borrower: l.borrower ?? null,
  studentId: l.student_id,
  staffId: l.staff_id,
  issuedAt: l.issued_at.toISOString(),
  dueOn: l.due_on,
  overdue: !l.returned_at && l.due_on < today,
  returnedAt: l.returned_at?.toISOString() ?? null,
  outcome: l.outcome,
  fineMinor: Number(l.fine_minor),
  fineStatus: l.fine_status,
  fineInvoiceId: l.fine_invoice_id,
});

/** Library (ADR 0014 section 5). */
@Controller('v1/library')
export class LibraryController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly fees: FeesService,
  ) {}

  // ---------------------------------------------------------------- settings

  @Get('settings')
  @RequirePermission(L.MANAGE)
  async getSettings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, (trx) => this.settings(trx));
  }

  @Put('settings')
  @RequirePermission(L.MANAGE)
  async putSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        loanDays: z.number().int().min(1).max(365),
        maxLoans: z.number().int().min(1).max(50),
        finePerDayMinor: minor,
        fineCapMinor: minor.nullable(),
      }),
      body,
    );
    this.authz.authorize(ctx, L.MANAGE, {});
    return this.db.run(ctx, async (trx) => {
      await trx
        .insertInto('app.library_setting')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          loan_days: b.loanDays,
          max_loans: b.maxLoans,
          fine_per_day_minor: b.finePerDayMinor,
          fine_cap_minor: b.fineCapMinor,
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc.column('tenant_id').doUpdateSet({
            loan_days: b.loanDays,
            max_loans: b.maxLoans,
            fine_per_day_minor: b.finePerDayMinor,
            fine_cap_minor: b.fineCapMinor,
            updated_at: new Date(),
          }),
        )
        .execute();
      await this.audit.record(trx, ctx, 'library.settings_changed', null, b);
      return this.settings(trx);
    });
  }

  // ---------------------------------------------------------------- catalogue

  /** Search the catalogue; anyone who may view the library sees it, with copies available. */
  @Get('titles')
  @RequirePermission(L.VIEW)
  async titles(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({ q: z.string().trim().max(100).optional(), branchId: uuid.optional() }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.library_title as t')
        .leftJoin('app.library_copy as c', 'c.title_id', 't.id')
        .select([
          't.id',
          't.branch_id',
          't.title',
          't.authors',
          't.isbn',
          't.publisher',
          't.published_year',
          't.subject',
          't.kind',
          't.replacement_minor',
          (eb) =>
            eb.fn.count<string>('c.id').filterWhere('c.status', '<>', 'withdrawn').as('copies'),
          (eb) =>
            eb.fn.count<string>('c.id').filterWhere('c.status', '=', 'available').as('available'),
        ])
        .groupBy('t.id')
        .orderBy('t.title')
        .limit(200);
      if (f.branchId) query = query.where('t.branch_id', '=', f.branchId);
      if (f.q) {
        const like = `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`).toLowerCase()}%`;
        query = query.where((eb) =>
          eb.or([
            eb(eb.fn('lower', ['t.title']), 'like', like),
            eb(eb.fn('lower', ['t.authors']), 'like', like),
            eb('t.isbn', '=', f.q!),
            eb.exists(
              eb
                .selectFrom('app.library_copy as c2')
                .select('c2.id')
                .whereRef('c2.title_id', '=', 't.id')
                .where((e2) => e2(e2.fn('lower', ['c2.accession_no']), '=', f.q!.toLowerCase())),
            ),
          ]),
        );
      }
      const rows = await query.execute();
      return {
        titles: rows.map((t) => ({
          id: t.id,
          branchId: t.branch_id,
          title: t.title,
          authors: t.authors,
          isbn: t.isbn,
          publisher: t.publisher,
          year: t.published_year,
          subject: t.subject,
          kind: t.kind,
          replacementMinor: t.replacement_minor === null ? null : Number(t.replacement_minor),
          copies: Number(t.copies),
          available: Number(t.available),
        })),
      };
    });
  }

  @Get('titles/:titleId')
  @RequirePermission(L.MANAGE)
  async title(@Param('titleId') id: string, @Ctx() ctx: RequestContext) {
    const titleId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const t = await this.titleRow(ctx, trx, titleId);
      const copies = await trx
        .selectFrom('app.library_copy as c')
        .leftJoin('app.library_loan as l', (j) =>
          j.onRef('l.copy_id', '=', 'c.id').on('l.returned_at', 'is', null),
        )
        .leftJoin('app.student as s', 's.id', 'l.student_id')
        .leftJoin('app.staff as st', 'st.id', 'l.staff_id')
        .select([
          'c.id',
          'c.accession_no',
          'c.shelf',
          'c.status',
          'l.id as loan_id',
          'l.due_on',
          's.full_name as student_name',
          'st.full_name as staff_name',
        ])
        .where('c.title_id', '=', t.id)
        .orderBy('c.accession_no')
        .execute();
      return {
        title: {
          id: t.id,
          title: t.title,
          authors: t.authors,
          isbn: t.isbn,
          branchId: t.branch_id,
        },
        copies: copies.map((c) => ({
          id: c.id,
          accessionNo: c.accession_no,
          shelf: c.shelf,
          status: c.status,
          loan: c.loan_id
            ? { id: c.loan_id, dueOn: c.due_on!, borrower: c.student_name ?? c.staff_name ?? '' }
            : null,
        })),
      };
    });
  }

  @Post('titles')
  @RequirePermission(L.MANAGE)
  async addTitle(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      titleBody.safeExtend({
        branchId: uuid,
        copies: z
          .array(z.object({ accessionNo: accession, shelf: optText(40) }))
          .max(200)
          .default([]),
      }),
      body,
    );
    this.authz.authorize(ctx, L.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      const tenantId = requireTenant(ctx).tenantId;
      const t = await trx
        .insertInto('app.library_title')
        .values({ tenant_id: tenantId, branch_id: b.branchId, ...titleValues(b) })
        .returning('id')
        .executeTakeFirstOrThrow();
      if (b.copies.length)
        await trx
          .insertInto('app.library_copy')
          .values(
            b.copies.map((c) => ({
              tenant_id: tenantId,
              title_id: t.id,
              accession_no: c.accessionNo,
              shelf: c.shelf,
            })),
          )
          .execute()
          .catch(dup('accession_exists', 'An accession number is already in use'));
      await this.audit.record(
        trx,
        ctx,
        'library.title_added',
        { type: 'library_title', id: t.id },
        {
          title: b.title,
          copies: b.copies.length,
        },
      );
      return { titleId: t.id };
    });
  }

  @Put('titles/:titleId')
  @RequirePermission(L.MANAGE)
  async updateTitle(
    @Param('titleId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const titleId = parse(uuid, id);
    const b = parse(titleBody, body);
    return this.db.run(ctx, async (trx) => {
      await this.titleRow(ctx, trx, titleId);
      await trx
        .updateTable('app.library_title')
        .set(titleValues(b))
        .where('id', '=', titleId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'library.title_updated',
        { type: 'library_title', id: titleId },
        {
          title: b.title,
        },
      );
      return { ok: true };
    });
  }

  @Post('titles/:titleId/copies')
  @RequirePermission(L.MANAGE)
  async addCopy(@Param('titleId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const titleId = parse(uuid, id);
    const b = parse(z.object({ accessionNo: accession, shelf: optText(40) }), body);
    return this.db.run(ctx, async (trx) => {
      await this.titleRow(ctx, trx, titleId);
      const c = await trx
        .insertInto('app.library_copy')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          title_id: titleId,
          accession_no: b.accessionNo,
          shelf: b.shelf,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(dup('accession_exists', 'This accession number is already in use'));
      await this.audit.record(
        trx,
        ctx,
        'library.copy_added',
        { type: 'library_copy', id: c.id },
        {
          accessionNo: b.accessionNo,
        },
      );
      return { copyId: c.id };
    });
  }

  /** Shelf, or withdraw a copy (and put it back); a copy on loan cannot be withdrawn. */
  @Put('copies/:copyId')
  @RequirePermission(L.MANAGE)
  async updateCopy(@Param('copyId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const copyId = parse(uuid, id);
    const b = parse(z.object({ shelf: optText(40), withdrawn: z.boolean() }), body);
    return this.db.run(ctx, async (trx) => {
      const c = await this.copy(ctx, trx, { id: copyId }, true);
      if (c.status === 'on_loan' && b.withdrawn)
        throw conflict('on_loan', 'Return the copy before withdrawing it');
      const status =
        c.status === 'on_loan'
          ? 'on_loan'
          : b.withdrawn
            ? 'withdrawn'
            : c.status === 'lost'
              ? 'lost'
              : 'available';
      await trx
        .updateTable('app.library_copy')
        .set({ shelf: b.shelf, status })
        .where('id', '=', copyId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'library.copy_updated',
        { type: 'library_copy', id: copyId },
        {
          status,
        },
      );
      return { ok: true, status };
    });
  }

  // ---------------------------------------------------------------- loans

  @Get('loans')
  @RequirePermission(L.MANAGE)
  async loans(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        status: z.enum(['open', 'overdue', 'fines', 'all']).default('open'),
        branchId: uuid.optional(),
        studentId: uuid.optional(),
        staffId: uuid.optional(),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const today = localDate(new Date(), requireTenant(ctx).timezone);
      let query = this.loanQuery(trx);
      if (f.status === 'open') query = query.where('l.returned_at', 'is', null);
      if (f.status === 'overdue')
        query = query.where('l.returned_at', 'is', null).where('l.due_on', '<', today);
      if (f.status === 'fines') query = query.where('l.fine_status', '=', 'pending');
      if (f.branchId) query = query.where('l.branch_id', '=', f.branchId);
      if (f.studentId) query = query.where('l.student_id', '=', f.studentId);
      if (f.staffId) query = query.where('l.staff_id', '=', f.staffId);
      const rows = (await query.orderBy('l.due_on').limit(500).execute()).filter((l) =>
        this.authz.can(ctx, L.MANAGE, { branchId: l.branch_id }),
      );
      return { today, loans: rows.map((l) => loanView(l, today)) };
    });
  }

  /** Issues a copy by accession number to a student or a staff member. */
  @Post('loans')
  @RequirePermission(L.MANAGE)
  async issue(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({ accessionNo: accession, studentId: uuid.nullish(), staffId: uuid.nullish() })
        .refine((x) => !!x.studentId !== !!x.staffId, {
          message: 'Give a student or a staff member',
          path: ['studentId'],
        }),
      body,
    );
    const tz = requireTenant(ctx).timezone;
    return this.db.run(ctx, async (trx) => {
      const c = await this.copy(ctx, trx, { accessionNo: b.accessionNo }, true);
      if (c.status !== 'available')
        throw conflict(
          `copy_${c.status}`,
          c.status === 'on_loan' ? 'This copy is already out' : 'This copy cannot be issued',
        );
      const borrower = b.studentId
        ? await trx
            .selectFrom('app.student')
            .select(['id', 'status', 'full_name'])
            .where('id', '=', b.studentId)
            .executeTakeFirst()
        : await trx
            .selectFrom('app.staff')
            .select(['id', 'status', 'full_name'])
            .where('id', '=', b.staffId!)
            .executeTakeFirst();
      if (!borrower) throw notFound(b.studentId ? 'Student' : 'Staff member');
      if (borrower.status !== 'active') throw conflict('borrower_inactive', 'This person has left');
      const s = await this.settings(trx);
      const open = await trx
        .selectFrom('app.library_loan')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where(b.studentId ? 'student_id' : 'staff_id', '=', borrower.id)
        .where('returned_at', 'is', null)
        .executeTakeFirstOrThrow();
      if (Number(open.n) >= s.maxLoans)
        throw conflict('loan_limit', `${borrower.full_name} already has ${s.maxLoans} books out`);
      const today = localDate(new Date(), tz);
      const loan = await trx
        .insertInto('app.library_loan')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          copy_id: c.id,
          branch_id: c.branch_id,
          student_id: b.studentId ?? null,
          staff_id: b.staffId ?? null,
          issued_by_user_id: requireSession(ctx).userId,
          due_on: addDays(today, s.loanDays),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('copy_on_loan', 'This copy is already out'));
      await trx
        .updateTable('app.library_copy')
        .set({ status: 'on_loan' })
        .where('id', '=', c.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'library.issued',
        { type: 'library_loan', id: loan.id },
        {
          accessionNo: c.accession_no,
          studentId: b.studentId ?? null,
          staffId: b.staffId ?? null,
          dueOn: loan.due_on,
        },
      );
      return {
        loan: loanView(
          { ...loan, title: c.title, accession_no: c.accession_no, borrower: borrower.full_name },
          today,
        ),
      };
    });
  }

  /**
   * Returns a copy (or records it lost). A late return is fined at the settings' rate,
   * capped; a lost copy also costs its replacement. A student's fine becomes a fee
   * invoice; a staff member's waits to be settled outside. A reason waives it instead.
   */
  @Post('loans/:loanId/return')
  @RequirePermission(L.MANAGE)
  @HttpCode(200)
  async giveBack(@Param('loanId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const loanId = parse(uuid, id);
    const b = parse(
      z.object({
        lost: z.boolean().default(false),
        replacementMinor: minor.nullish(),
        waiveReason: optText(300),
      }),
      body ?? {},
    );
    const tz = requireTenant(ctx).timezone;
    return this.db.run(ctx, async (trx) => {
      const l = await this.loan(ctx, trx, loanId);
      if (l.returned_at) throw conflict('already_returned', 'This loan is already closed');
      const today = localDate(new Date(), tz);
      const s = await this.settings(trx);
      const late = overdueFine(l.due_on, today, s);
      const replacement = b.lost
        ? (b.replacementMinor ?? (l.replacement_minor === null ? 0 : Number(l.replacement_minor)))
        : 0;
      const fine = late.fineMinor + replacement;
      let status: 'none' | 'pending' | 'invoiced' | 'waived' = fine === 0 ? 'none' : 'pending';
      let invoiceId: string | null = null;
      if (fine > 0 && b.waiveReason) status = 'waived';
      else if (fine > 0 && l.student_id) {
        invoiceId = await this.fees.addModuleCharge(trx, ctx, 'Library fine', {
          studentId: l.student_id,
          branchId: l.student_branch_id ?? l.branch_id,
          title: (b.lost
            ? `Library: lost "${l.title}" (${l.accession_no})`
            : `Library fine: "${l.title}" returned ${late.daysLate} day(s) late`
          ).slice(0, 200),
          amountMinor: fine,
          dueOn: today,
        });
        status = 'invoiced';
      }
      const row = await trx
        .updateTable('app.library_loan')
        .set({
          returned_at: new Date(),
          returned_by_user_id: requireSession(ctx).userId,
          outcome: b.lost ? 'lost' : 'returned',
          fine_minor: fine,
          fine_status: status,
          fine_invoice_id: invoiceId,
          waive_reason: status === 'waived' ? b.waiveReason : null,
        })
        .where('id', '=', l.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('app.library_copy')
        .set({ status: b.lost ? 'lost' : 'available' })
        .where('id', '=', l.copy_id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        b.lost ? 'library.lost' : 'library.returned',
        { type: 'library_loan', id: l.id },
        {
          daysLate: late.daysLate,
          fineMinor: fine,
          fineStatus: status,
          invoiceId,
          waiveReason: status === 'waived' ? b.waiveReason : undefined,
        },
      );
      return {
        loan: loanView({ ...row, title: l.title, accession_no: l.accession_no }, today),
        daysLate: late.daysLate,
      };
    });
  }

  /** A pending fine (staff, or not yet invoiced) is waived with a reason, or marked settled. */
  @Post('loans/:loanId/fine')
  @RequirePermission(L.MANAGE)
  @HttpCode(200)
  async fine(@Param('loanId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const loanId = parse(uuid, id);
    const b = parse(
      z.union([
        z.object({ action: z.literal('waive'), reason: text(300) }),
        z.object({ action: z.literal('settled') }),
      ]),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const l = await this.loan(ctx, trx, loanId);
      if (l.fine_status !== 'pending')
        throw conflict(
          'fine_not_pending',
          l.fine_status === 'invoiced'
            ? 'This fine is on a fee invoice; cancel or concede it in fees'
            : 'There is no pending fine on this loan',
        );
      await trx
        .updateTable('app.library_loan')
        .set(
          b.action === 'waive'
            ? { fine_status: 'waived', waive_reason: b.reason }
            : { fine_status: 'settled_outside' },
        )
        .where('id', '=', l.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        b.action === 'waive' ? 'library.fine_waived' : 'library.fine_settled',
        { type: 'library_loan', id: l.id },
        { fineMinor: Number(l.fine_minor), reason: b.action === 'waive' ? b.reason : undefined },
      );
      return { ok: true };
    });
  }

  /** For students and parents: loans out now and the last few returned. */
  @Get('mine')
  @RequirePermission(L.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = ctx.member!.subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])].filter((sid) =>
      this.authz.can(ctx, L.VIEW, { studentId: sid }),
    );
    return this.db.run(ctx, async (trx) => {
      const today = localDate(new Date(), requireTenant(ctx).timezone);
      if (!ids.length) return { today, loans: [] };
      const rows = await this.loanQuery(trx)
        .where('l.student_id', 'in', ids)
        .where((eb) =>
          eb.or([
            eb('l.returned_at', 'is', null),
            eb('l.returned_at', '>', new Date(Date.now() - 60 * 86_400_000)),
          ]),
        )
        .orderBy('l.issued_at', 'desc')
        .execute();
      return { today, loans: rows.map((l) => loanView(l, today)) };
    });
  }

  // ---------------------------------------------------------------- helpers

  private async settings(trx: TenantTrx): Promise<Settings> {
    const s = await trx.selectFrom('app.library_setting').selectAll().executeTakeFirst();
    return {
      loanDays: s?.loan_days ?? 14,
      maxLoans: s?.max_loans ?? 3,
      finePerDayMinor: s ? Number(s.fine_per_day_minor) : 0,
      fineCapMinor: s?.fine_cap_minor === null || !s ? null : Number(s.fine_cap_minor),
    };
  }

  private loanQuery(trx: TenantTrx) {
    return trx
      .selectFrom('app.library_loan as l')
      .innerJoin('app.library_copy as c', 'c.id', 'l.copy_id')
      .innerJoin('app.library_title as t', 't.id', 'c.title_id')
      .leftJoin('app.student as s', 's.id', 'l.student_id')
      .leftJoin('app.staff as st', 'st.id', 'l.staff_id')
      .select([
        'l.id',
        'l.copy_id',
        'l.branch_id',
        'l.student_id',
        'l.staff_id',
        'l.issued_at',
        'l.due_on',
        'l.returned_at',
        'l.outcome',
        'l.fine_minor',
        'l.fine_status',
        'l.fine_invoice_id',
        'l.waive_reason',
        't.title',
        'c.accession_no',
        (eb) => eb.fn.coalesce('s.full_name', 'st.full_name').as('borrower'),
      ]);
  }

  private async loan(ctx: RequestContext, trx: TenantTrx, id: string) {
    const l = await trx
      .selectFrom('app.library_loan as l')
      .innerJoin('app.library_copy as c', 'c.id', 'l.copy_id')
      .innerJoin('app.library_title as t', 't.id', 'c.title_id')
      .leftJoin('app.student as s', 's.id', 'l.student_id')
      .selectAll('l')
      .select([
        't.title',
        't.replacement_minor',
        'c.accession_no',
        's.branch_id as student_branch_id',
      ])
      .where('l.id', '=', id)
      .forUpdate('l')
      .executeTakeFirst();
    if (!l) throw notFound('Loan');
    this.authz.authorize(ctx, L.MANAGE, { branchId: l.branch_id });
    return l;
  }

  private async titleRow(ctx: RequestContext, trx: TenantTrx, id: string) {
    const t = await trx
      .selectFrom('app.library_title')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!t) throw notFound('Title');
    this.authz.authorize(ctx, L.MANAGE, { branchId: t.branch_id });
    return t;
  }

  private async copy(
    ctx: RequestContext,
    trx: TenantTrx,
    by: { id: string } | { accessionNo: string },
    lock = false,
  ) {
    let q = trx
      .selectFrom('app.library_copy as c')
      .innerJoin('app.library_title as t', 't.id', 'c.title_id')
      .select(['c.id', 'c.accession_no', 'c.status', 't.branch_id', 't.title']);
    q =
      'id' in by
        ? q.where('c.id', '=', by.id)
        : q.where((eb) =>
            eb(eb.fn('lower', ['c.accession_no']), '=', by.accessionNo.toLowerCase()),
          );
    const c = await (lock ? q.forUpdate('c') : q).executeTakeFirst();
    if (!c) throw notFound('Copy');
    this.authz.authorize(ctx, L.MANAGE, { branchId: c.branch_id });
    return c;
  }
}

const titleBody = z.object({
  title: text(300),
  authors: optText(300),
  isbn: z
    .string()
    .trim()
    .regex(/^[0-9X-]{10,17}$/, 'Not an ISBN')
    .nullish(),
  publisher: optText(200),
  year: z.number().int().min(1400).max(2200).nullish(),
  subject: optText(120),
  kind: z.enum(['book', 'periodical', 'media', 'other']).default('book'),
  replacementMinor: minor.nullish(),
});

function titleValues(b: z.infer<typeof titleBody>) {
  return {
    title: b.title,
    authors: b.authors,
    isbn: b.isbn ?? null,
    publisher: b.publisher,
    published_year: b.year ?? null,
    subject: b.subject,
    kind: b.kind,
    replacement_minor: b.replacementMinor ?? null,
  };
}

function dup(code: string, message: string) {
  return (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw conflict(code, message);
    throw e;
  };
}
