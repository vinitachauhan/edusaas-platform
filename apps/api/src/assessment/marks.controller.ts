import { Body, Controller, Get, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { MARK_STATUSES } from '@edusaas/domain';
import type { SheetStatusValue } from '@edusaas/db';
import { AuditService } from '../audit/audit.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, forbidden } from '../common/errors';
import { Ctx, requireSession, type RequestContext } from '../common/request-context';
import { optText } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AssessmentService, P } from './assessment.service';

const sheetKey = z.object({ componentId: uuid, groupId: uuid });

/**
 * Mark sheets and Flow 5 (ADR 0009 §2): the Subject Teacher enters and submits, the HOD
 * moderates, the Principal approves. Each step checks scope on the sheet's own target.
 */
@Controller('v1/marks')
export class MarksController {
  constructor(
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly svc: AssessmentService,
  ) {}

  /** Sheets the caller can see: one assessment's, or every assessment of the current year. */
  @Get('sheets')
  @RequirePermission(P.VIEW)
  async sheets(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ assessmentId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let aq = trx.selectFrom('app.assessment').selectAll().orderBy('starts_on').orderBy('name');
      if (f.assessmentId) aq = aq.where('id', '=', f.assessmentId);
      else aq = aq.where('academic_year_id', '=', (await this.svc.year(trx)).id);
      const assessments = await aq.execute();
      if (!assessments.length) return { sheets: [] };
      const components = await trx
        .selectFrom('app.assessment_component as c')
        .innerJoin('app.subject as s', 's.id', 'c.subject_id')
        .select([
          'c.id',
          'c.assessment_id',
          'c.subject_id',
          'c.name',
          'c.max_marks',
          's.name as subject_name',
          's.department_id',
        ])
        .where(
          'c.assessment_id',
          'in',
          assessments.map((a) => a.id),
        )
        .orderBy('s.name')
        .orderBy('c.name')
        .execute();
      if (!components.length) return { sheets: [] };
      const ids = components.map((c) => c.id);
      const rows = await trx
        .selectFrom('app.mark_sheet')
        .select(['component_id', 'group_id', 'status', 'returned_note', 'updated_at'])
        .where('component_id', 'in', ids)
        .execute();
      const status = new Map(rows.map((r) => [`${r.component_id}:${r.group_id}`, r]));
      const { rows: counts } = await sql<{ component_id: string; group_id: string; n: string }>`
        select m.component_id, s.group_id, count(*) as n
          from app.mark m join app.student s on s.id = m.student_id
         where m.component_id in (${sql.join(ids)}) and s.status = 'active'
         group by m.component_id, s.group_id`.execute(trx);
      const entered = new Map(counts.map((c) => [`${c.component_id}:${c.group_id}`, Number(c.n)]));
      const { rows: sizes } = await sql<{ group_id: string; n: string }>`
        select group_id, count(*) as n from app.student where status = 'active' group by group_id`.execute(
        trx,
      );
      const size = new Map(sizes.map((s) => [s.group_id, Number(s.n)]));

      const out = [];
      for (const a of assessments) {
        const groups = tree.descendants(a.group_id).filter((g) => (size.get(g) ?? 0) > 0);
        for (const c of components.filter((x) => x.assessment_id === a.id))
          for (const g of groups) {
            const row = status.get(`${c.id}:${g}`);
            const st: SheetStatusValue = row?.status ?? 'draft';
            const locked = this.svc.isLocked(a, st);
            const target = this.svc.sheetTarget(tree, g, c.subject_id, c.department_id);
            const can = this.svc.abilities(ctx, target, st, locked);
            if (!can.view) continue;
            out.push({
              assessmentId: a.id,
              assessmentName: a.name,
              componentId: c.id,
              componentName: c.name,
              subjectId: c.subject_id,
              subjectName: c.subject_name,
              maxMarks: Number(c.max_marks),
              groupId: g,
              groupName: tree.displayName(g),
              status: st,
              locked,
              locksAt: a.locks_at,
              returnedNote: row?.returned_note ?? null,
              entered: entered.get(`${c.id}:${g}`) ?? 0,
              students: size.get(g) ?? 0,
              canEnter: can.enter,
              canModerate: can.moderate || can.markModerated,
              canApprove: can.approve,
              canEditAfterLock: can.editAfterLock,
            });
          }
      }
      return { sheets: out };
    });
  }

  @Get('sheet')
  @RequirePermission(P.VIEW)
  async sheet(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const k = parse(sheetKey, q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      return this.view(ctx, trx, tree, k.componentId, k.groupId);
    });
  }

  @Put('sheet')
  @RequirePermission(P.VIEW)
  async save(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      sheetKey.extend({
        marks: z
          .array(
            z.object({
              studentId: uuid,
              score: z.number().nullable(),
              status: z.enum(MARK_STATUSES).default('scored'),
            }),
          )
          .max(500),
        reason: optText(500),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const r = await this.svc.saveMarks(ctx, trx, tree, b);
      return { ...r, sheet: await this.view(ctx, trx, tree, b.componentId, b.groupId) };
    });
  }

  @Post('sheet/submit')
  @RequirePermission(P.VIEW)
  submit(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    return this.transition('submit', body, ctx);
  }

  @Post('sheet/moderate')
  @RequirePermission(P.VIEW)
  moderate(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    return this.transition('moderate', body, ctx);
  }

  @Post('sheet/approve')
  @RequirePermission(P.VIEW)
  approve(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    return this.transition('approve', body, ctx);
  }

  @Post('sheet/return')
  @RequirePermission(P.VIEW)
  sendBack(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    return this.transition('return', body, ctx);
  }

  /** submit (teacher), moderate (HOD), approve (Principal), return (to the teacher). */
  private async transition(
    act: 'submit' | 'moderate' | 'approve' | 'return',
    body: unknown,
    ctx: RequestContext,
  ) {
    const b = parse(sheetKey.extend({ note: optText(500) }), body);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.svc.loadSheet(ctx, trx, tree, b.componentId, b.groupId);
      const now = new Date();
      const bad = () =>
        new AppError(
          409,
          'wrong_state',
          `This sheet is ${s.sheet.status}; it cannot be ${act === 'return' ? 'returned' : `${act}d`} now`,
        );
      let set: Record<string, unknown>;
      if (act === 'submit') {
        if (s.sheet.status !== 'draft') throw bad();
        if (!s.can.submit) throw forbidden();
        const roster = await this.svc.roster(trx, b.groupId);
        const marked = await trx
          .selectFrom('app.mark')
          .select('student_id')
          .where('component_id', '=', b.componentId)
          .where(
            'student_id',
            'in',
            roster.length ? roster.map((r) => r.id) : ['00000000-0000-0000-0000-000000000000'],
          )
          .where((eb) => eb.or([eb('status', '<>', 'scored'), eb('score', 'is not', null)]))
          .execute();
        const have = new Set(marked.map((m) => m.student_id));
        const missing = roster.filter((r) => !have.has(r.id));
        if (missing.length)
          throw new AppError(409, 'marks_missing', 'Every student needs a mark, absent or exempt', {
            students: missing.map((m) => ({ id: m.id, name: m.full_name })),
          });
        set = {
          status: 'submitted',
          submitted_by_user_id: userId,
          submitted_at: now,
          returned_note: null,
        };
      } else if (act === 'moderate') {
        if (s.sheet.status !== 'submitted') throw bad();
        if (!s.can.markModerated) throw forbidden();
        set = { status: 'moderated', moderated_by_user_id: userId, moderated_at: now };
      } else if (act === 'approve') {
        if (s.sheet.status !== 'moderated' && s.sheet.status !== 'submitted') throw bad();
        if (!s.can.approve) throw forbidden();
        set = {
          status: 'approved',
          approved_by_user_id: userId,
          approved_at: now,
          // Approving straight from "submitted" is the approver moderating too.
          ...(s.sheet.status === 'submitted'
            ? { moderated_by_user_id: userId, moderated_at: now }
            : {}),
        };
      } else {
        if (s.sheet.status !== 'submitted' && s.sheet.status !== 'moderated') throw bad();
        if (!s.can.return) throw forbidden();
        if (!b.note) throw badRequest('note_required', 'Say what needs to change');
        set = { status: 'draft', returned_note: b.note };
      }
      await trx
        .updateTable('app.mark_sheet')
        .set({ ...set, updated_at: now })
        .where('id', '=', s.sheet.id)
        .execute();
      if (act === 'approve' || act === 'return') await this.svc.markStale(trx, [s.assessment.id]);
      await this.audit.record(
        trx,
        ctx,
        `marks.sheet_${act === 'return' ? 'returned' : `${act}d`}`,
        { type: 'mark_sheet', id: s.sheet.id },
        {
          componentId: b.componentId,
          groupId: b.groupId,
          assessmentId: s.assessment.id,
          note: b.note ?? null,
        },
      );
      return this.view(ctx, trx, tree, b.componentId, b.groupId);
    });
  }

  private async view(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    componentId: string,
    groupId: string,
  ) {
    const s = await this.svc.loadSheet(ctx, trx, tree, componentId, groupId);
    const roster = await this.svc.roster(trx, groupId);
    const marks = new Map(
      (
        await trx
          .selectFrom('app.mark')
          .select(['student_id', 'score', 'status', 'updated_at'])
          .where('component_id', '=', componentId)
          .execute()
      ).map((m) => [m.student_id, m]),
    );
    return {
      assessment: {
        id: s.assessment.id,
        name: s.assessment.name,
        kind: s.assessment.kind,
        lockOn: s.assessment.lock_on,
        locksAt: s.assessment.locks_at,
      },
      component: {
        id: s.component.id,
        name: s.component.name,
        subjectId: s.component.subject_id,
        subjectName: s.component.subject_name,
        maxMarks: Number(s.component.max_marks),
        passMarks: s.component.pass_marks === null ? null : Number(s.component.pass_marks),
      },
      group: { id: groupId, name: tree.displayName(groupId) },
      sheet: {
        id: s.sheet.id,
        status: s.sheet.status,
        submittedAt: s.sheet.submitted_at,
        moderatedAt: s.sheet.moderated_at,
        approvedAt: s.sheet.approved_at,
        returnedNote: s.sheet.returned_note,
      },
      locked: s.locked,
      can: s.can,
      students: roster.map((r) => {
        const m = marks.get(r.id);
        return {
          id: r.id,
          name: r.full_name,
          rollNo: r.roll_no,
          admissionNo: r.admission_no,
          score: m?.score === null || m?.score === undefined ? null : Number(m.score),
          status: m?.status ?? null,
        };
      }),
    };
  }
}
