import { Body, Controller, Delete, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { ASSESSMENT_KINDS } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { hhmm, isoDate, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AssessmentService, P } from './assessment.service';

const marks = z.number().positive().max(9999.99);

const componentFields = z.object({
  subjectId: uuid,
  name: text(60).default('Theory'),
  maxMarks: marks,
  passMarks: z.number().min(0).max(9999.99).nullable().optional(),
  credits: z.number().min(0).max(99.9).nullable().optional(),
  examDate: isoDate.nullable().optional(),
  startsAt: hhmm.nullable().optional(),
  endsAt: hhmm.nullable().optional(),
  roomId: uuid.nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});

const hm = (t: string | null) => (t ? t.slice(0, 5) : null);

/**
 * Assessments, their components and the exam schedule (ADR 0009 §1). Students and
 * parents see their class's schedule through assessments.view (self, linked_children).
 */
@Controller('v1')
export class AssessmentsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly svc: AssessmentService,
  ) {}

  @Get('assessments')
  @RequirePermission(P.VIEW)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        academicYearId: uuid.optional(),
        groupId: uuid.optional(),
        termId: uuid.optional(),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const year = await this.svc.year(trx, f.academicYearId);
      let query = trx
        .selectFrom('app.assessment')
        .selectAll()
        .where('academic_year_id', '=', year.id)
        .orderBy('starts_on')
        .orderBy('name');
      if (f.termId) query = query.where('term_id', '=', f.termId);
      if (f.groupId) {
        // The group's assessments plus those set for its class or programme above it.
        const related = [...tree.chain(f.groupId).map((g) => g.id), ...tree.descendants(f.groupId)];
        query = query.where('group_id', 'in', related);
      }
      const rows = (await query.execute()).filter((a) =>
        this.authz.can(ctx, P.VIEW, this.svc.assessmentTarget(tree, a.group_id)),
      );
      const components = rows.length
        ? await trx
            .selectFrom('app.assessment_component as c')
            .innerJoin('app.subject as s', 's.id', 'c.subject_id')
            .leftJoin('app.room as r', 'r.id', 'c.room_id')
            .selectAll('c')
            .select(['s.name as subject_name', 'r.name as room_name'])
            .where(
              'c.assessment_id',
              'in',
              rows.map((r) => r.id),
            )
            .orderBy('c.exam_date')
            .orderBy('c.starts_at')
            .orderBy('c.sort_order')
            .orderBy('s.name')
            .execute()
        : [];
      return {
        academicYear: { id: year.id, name: year.name },
        assessments: rows.map((a) => ({
          ...this.view(tree, a, ctx),
          components: components
            .filter((c) => c.assessment_id === a.id)
            .map((c) => this.componentView(c)),
        })),
      };
    });
  }

  @Get('assessments/:assessmentId')
  @RequirePermission(P.VIEW)
  async get(@Param('assessmentId') id: string, @Ctx() ctx: RequestContext) {
    const assessmentId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.svc.assessment(trx, assessmentId);
      this.authz.authorize(ctx, P.VIEW, this.svc.assessmentTarget(tree, a.group_id));
      const components = await trx
        .selectFrom('app.assessment_component as c')
        .innerJoin('app.subject as s', 's.id', 'c.subject_id')
        .leftJoin('app.room as r', 'r.id', 'c.room_id')
        .selectAll('c')
        .select(['s.name as subject_name', 'r.name as room_name'])
        .where('c.assessment_id', '=', a.id)
        .orderBy('c.sort_order')
        .orderBy('s.name')
        .orderBy('c.name')
        .execute();
      return {
        ...this.view(tree, a, ctx),
        components: components.map((c) => this.componentView(c)),
      };
    });
  }

  @Post('assessments')
  @RequirePermission(P.MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        groupId: uuid,
        academicYearId: uuid.optional(),
        termId: uuid.nullable().optional(),
        name: text(80),
        kind: z.enum(ASSESSMENT_KINDS),
        startsOn: isoDate,
        endsOn: isoDate.nullable().optional(),
        lockOn: isoDate.nullable().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, g.id));
      const year = await this.svc.year(trx, b.academicYearId);
      await this.checkDates(
        trx,
        year,
        b.termId ?? null,
        b.startsOn,
        b.endsOn ?? null,
        b.lockOn ?? null,
      );
      const a = await trx
        .insertInto('app.assessment')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: g.branch_id,
          academic_year_id: year.id,
          term_id: b.termId ?? null,
          group_id: g.id,
          name: b.name,
          kind: b.kind,
          starts_on: b.startsOn,
          ends_on: b.endsOn ?? null,
          lock_on: b.lockOn ?? null,
          locks_at: this.svc.locksAt(ctx, b.lockOn ?? null),
          created_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'assessment.created',
        { type: 'assessment', id: a.id },
        {
          name: a.name,
          groupId: a.group_id,
          kind: a.kind,
        },
      );
      return { ...this.view(tree, a, ctx), components: [] };
    });
  }

  @Patch('assessments/:assessmentId')
  @RequirePermission(P.MANAGE)
  async update(
    @Param('assessmentId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const assessmentId = parse(uuid, id);
    const b = parse(
      z.object({
        termId: uuid.nullable().optional(),
        name: text(80).optional(),
        kind: z.enum(ASSESSMENT_KINDS).optional(),
        startsOn: isoDate.optional(),
        endsOn: isoDate.nullable().optional(),
        lockOn: isoDate.nullable().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.svc.assessment(trx, assessmentId);
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, a.group_id));
      const next = {
        term_id: b.termId === undefined ? a.term_id : b.termId,
        name: b.name ?? a.name,
        kind: b.kind ?? a.kind,
        starts_on: b.startsOn ?? a.starts_on,
        ends_on: b.endsOn === undefined ? a.ends_on : b.endsOn,
        lock_on: b.lockOn === undefined ? a.lock_on : b.lockOn,
      };
      const year = await this.svc.year(trx, a.academic_year_id);
      await this.checkDates(trx, year, next.term_id, next.starts_on, next.ends_on, next.lock_on);
      const updated = await trx
        .updateTable('app.assessment')
        .set({ ...next, locks_at: this.svc.locksAt(ctx, next.lock_on), updated_at: new Date() })
        .where('id', '=', a.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'assessment.updated',
        { type: 'assessment', id: a.id },
        {
          ...b,
          ...(b.lockOn !== undefined && b.lockOn !== a.lock_on ? { lockFrom: a.lock_on } : {}),
        },
      );
      return this.view(tree, updated, ctx);
    });
  }

  @Delete('assessments/:assessmentId')
  @RequirePermission(P.MANAGE)
  async remove(@Param('assessmentId') id: string, @Ctx() ctx: RequestContext) {
    const assessmentId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.svc.assessment(trx, assessmentId);
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, a.group_id));
      const marked = await trx
        .selectFrom('app.mark as m')
        .innerJoin('app.assessment_component as c', 'c.id', 'm.component_id')
        .select('m.student_id')
        .where('c.assessment_id', '=', a.id)
        .limit(1)
        .executeTakeFirst();
      if (marked) throw conflict('has_marks', 'Marks have been entered for this assessment');
      const used = await trx
        .selectFrom('app.result_set_assessment')
        .select('result_set_id')
        .where('assessment_id', '=', a.id)
        .limit(1)
        .executeTakeFirst();
      if (used) throw conflict('in_result_set', 'A result set uses this assessment');
      await trx.deleteFrom('app.assessment').where('id', '=', a.id).execute();
      await this.audit.record(
        trx,
        ctx,
        'assessment.deleted',
        { type: 'assessment', id: a.id },
        { name: a.name },
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- components

  @Post('assessments/:assessmentId/components')
  @RequirePermission(P.MANAGE)
  async addComponent(
    @Param('assessmentId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const assessmentId = parse(uuid, id);
    const b = parse(componentFields, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.svc.assessment(trx, assessmentId);
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, a.group_id));
      await this.checkComponent(trx, a, b);
      const dup = await trx
        .selectFrom('app.assessment_component')
        .select('id')
        .where('assessment_id', '=', a.id)
        .where('subject_id', '=', b.subjectId)
        .where('name', '=', b.name)
        .executeTakeFirst();
      if (dup)
        throw conflict('component_exists', 'This subject already has a paper with that name');
      const c = await trx
        .insertInto('app.assessment_component')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          assessment_id: a.id,
          subject_id: b.subjectId,
          name: b.name,
          max_marks: b.maxMarks,
          pass_marks: b.passMarks ?? null,
          credits: b.credits ?? null,
          exam_date: b.examDate ?? null,
          starts_at: b.startsAt ?? null,
          ends_at: b.endsAt ?? null,
          room_id: b.roomId ?? null,
          sort_order: b.sortOrder ?? 0,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.svc.markStale(trx, [a.id]);
      await this.audit.record(
        trx,
        ctx,
        'assessment.component_added',
        { type: 'assessment', id: a.id },
        {
          componentId: c.id,
          subjectId: b.subjectId,
          name: b.name,
          maxMarks: b.maxMarks,
        },
      );
      return this.componentView(await this.componentRow(trx, c.id));
    });
  }

  @Patch('assessment-components/:componentId')
  @RequirePermission(P.MANAGE)
  async updateComponent(
    @Param('componentId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const componentId = parse(uuid, id);
    const b = parse(componentFields.omit({ subjectId: true }).partial(), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const c = await this.svc.component(trx, componentId);
      const a = await this.svc.assessment(trx, c.assessment_id);
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, a.group_id));
      const merged = {
        subjectId: c.subject_id,
        maxMarks: b.maxMarks ?? Number(c.max_marks),
        passMarks:
          b.passMarks === undefined
            ? c.pass_marks === null
              ? null
              : Number(c.pass_marks)
            : b.passMarks,
        examDate: b.examDate === undefined ? c.exam_date : b.examDate,
        startsAt: b.startsAt === undefined ? hm(c.starts_at) : b.startsAt,
        endsAt: b.endsAt === undefined ? hm(c.ends_at) : b.endsAt,
        roomId: b.roomId === undefined ? c.room_id : b.roomId,
      };
      await this.checkComponent(trx, a, merged);
      if (b.maxMarks !== undefined) {
        const top = await trx
          .selectFrom('app.mark')
          .select((eb) => eb.fn.max('score').as('top'))
          .where('component_id', '=', c.id)
          .executeTakeFirst();
        if (top?.top !== null && top?.top !== undefined && Number(top.top) > b.maxMarks)
          throw new AppError(
            409,
            'max_below_scores',
            'Some marks are higher than the new maximum',
            {
              highest: Number(top.top),
            },
          );
      }
      if (b.name && b.name !== c.name) {
        const dup = await trx
          .selectFrom('app.assessment_component')
          .select('id')
          .where('assessment_id', '=', a.id)
          .where('subject_id', '=', c.subject_id)
          .where('name', '=', b.name)
          .executeTakeFirst();
        if (dup)
          throw conflict('component_exists', 'This subject already has a paper with that name');
      }
      await trx
        .updateTable('app.assessment_component')
        .set({
          ...(b.name ? { name: b.name } : {}),
          max_marks: merged.maxMarks,
          pass_marks: merged.passMarks,
          ...(b.credits !== undefined ? { credits: b.credits } : {}),
          exam_date: merged.examDate,
          starts_at: merged.startsAt,
          ends_at: merged.endsAt,
          room_id: merged.roomId,
          ...(b.sortOrder !== undefined ? { sort_order: b.sortOrder } : {}),
        })
        .where('id', '=', c.id)
        .execute();
      if (b.maxMarks !== undefined || b.credits !== undefined || b.name !== undefined)
        await this.svc.markStale(trx, [a.id]);
      await this.audit.record(
        trx,
        ctx,
        'assessment.component_updated',
        { type: 'assessment', id: a.id },
        {
          componentId: c.id,
          ...b,
        },
      );
      return this.componentView(await this.componentRow(trx, c.id));
    });
  }

  @Delete('assessment-components/:componentId')
  @RequirePermission(P.MANAGE)
  async removeComponent(@Param('componentId') id: string, @Ctx() ctx: RequestContext) {
    const componentId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const c = await this.svc.component(trx, componentId);
      const a = await this.svc.assessment(trx, c.assessment_id);
      this.authz.authorize(ctx, P.MANAGE, this.svc.assessmentTarget(tree, a.group_id));
      const marked = await trx
        .selectFrom('app.mark')
        .select('student_id')
        .where('component_id', '=', c.id)
        .limit(1)
        .executeTakeFirst();
      if (marked) throw conflict('has_marks', 'Marks have been entered for this paper');
      await trx.deleteFrom('app.assessment_component').where('id', '=', c.id).execute();
      await this.svc.markStale(trx, [a.id]);
      await this.audit.record(
        trx,
        ctx,
        'assessment.component_removed',
        { type: 'assessment', id: a.id },
        {
          componentId: c.id,
        },
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- helpers

  private async checkDates(
    trx: TenantTrx,
    year: { id: string; starts_on: string; ends_on: string },
    termId: string | null,
    startsOn: string,
    endsOn: string | null,
    lockOn: string | null,
  ) {
    if (termId) {
      const term = await trx
        .selectFrom('app.term')
        .select('academic_year_id')
        .where('id', '=', termId)
        .executeTakeFirst();
      if (!term || term.academic_year_id !== year.id)
        throw badRequest('term_not_in_year', 'The term is not in this academic year');
    }
    if (startsOn < year.starts_on || startsOn > year.ends_on)
      throw badRequest('outside_year', 'The assessment must start inside the academic year');
    if (endsOn && endsOn < startsOn)
      throw badRequest('bad_dates', 'The end date is before the start');
    if (lockOn && lockOn < startsOn)
      throw badRequest('bad_lock_date', 'The marks lock date is before the assessment starts');
  }

  private async checkComponent(
    trx: TenantTrx,
    a: { starts_on: string; ends_on: string | null; branch_id: string },
    b: {
      subjectId: string;
      maxMarks: number;
      passMarks?: number | null;
      examDate?: string | null;
      startsAt?: string | null;
      endsAt?: string | null;
      roomId?: string | null;
    },
  ) {
    const subject = await trx
      .selectFrom('app.subject')
      .select('id')
      .where('id', '=', b.subjectId)
      .executeTakeFirst();
    if (!subject) throw notFound('Subject');
    if (b.passMarks !== null && b.passMarks !== undefined && b.passMarks > b.maxMarks)
      throw badRequest('pass_above_max', 'Pass marks are above the maximum');
    if (b.startsAt && b.endsAt && b.endsAt <= b.startsAt)
      throw badRequest('bad_times', 'The paper ends before it starts');
    if (b.examDate && (b.examDate < a.starts_on || (a.ends_on && b.examDate > a.ends_on)))
      throw badRequest('outside_assessment', 'The paper date is outside the assessment dates');
    if (b.roomId) {
      const room = await trx
        .selectFrom('app.room')
        .select('branch_id')
        .where('id', '=', b.roomId)
        .executeTakeFirst();
      if (!room || room.branch_id !== a.branch_id) throw notFound('Room');
    }
  }

  private componentRow(trx: TenantTrx, id: string) {
    return trx
      .selectFrom('app.assessment_component as c')
      .innerJoin('app.subject as s', 's.id', 'c.subject_id')
      .leftJoin('app.room as r', 'r.id', 'c.room_id')
      .selectAll('c')
      .select(['s.name as subject_name', 'r.name as room_name'])
      .where('c.id', '=', id)
      .executeTakeFirstOrThrow();
  }

  private componentView(c: {
    id: string;
    subject_id: string;
    subject_name: string;
    name: string;
    max_marks: string;
    pass_marks: string | null;
    credits: string | null;
    exam_date: string | null;
    starts_at: string | null;
    ends_at: string | null;
    room_id: string | null;
    room_name: string | null;
    sort_order: number;
  }) {
    return {
      id: c.id,
      subjectId: c.subject_id,
      subjectName: c.subject_name,
      name: c.name,
      maxMarks: Number(c.max_marks),
      passMarks: c.pass_marks === null ? null : Number(c.pass_marks),
      credits: c.credits === null ? null : Number(c.credits),
      examDate: c.exam_date,
      startsAt: hm(c.starts_at),
      endsAt: hm(c.ends_at),
      roomId: c.room_id,
      roomName: c.room_name,
      sortOrder: c.sort_order,
    };
  }

  private view(
    tree: GroupTree,
    a: {
      id: string;
      group_id: string;
      branch_id: string;
      academic_year_id: string;
      term_id: string | null;
      name: string;
      kind: string;
      starts_on: string;
      ends_on: string | null;
      lock_on: string | null;
      locks_at: Date | null;
    },
    ctx: RequestContext,
  ) {
    const target = this.svc.assessmentTarget(tree, a.group_id);
    return {
      id: a.id,
      groupId: a.group_id,
      groupName: tree.displayName(a.group_id),
      branchId: a.branch_id,
      academicYearId: a.academic_year_id,
      termId: a.term_id,
      name: a.name,
      kind: a.kind,
      startsOn: a.starts_on,
      endsOn: a.ends_on,
      lockOn: a.lock_on,
      locksAt: a.locks_at,
      locked: !!a.locks_at && a.locks_at <= new Date(),
      canManage: this.authz.can(ctx, P.MANAGE, target),
    };
  }
}
