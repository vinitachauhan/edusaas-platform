import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { roundTo, scoreAttempt, seededShuffle } from '@edusaas/domain';
import type { QuestionSnapshot } from '@edusaas/db';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AssessmentService, P } from './assessment.service';

const OPTION_IDS = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

const questionFields = z
  .object({
    groupId: uuid,
    subjectId: uuid,
    text: text(2000),
    options: z.array(z.string().trim().min(1).max(500)).min(2).max(8),
    /** Indexes into options. */
    correct: z.array(z.number().int().min(0).max(7)).min(1).max(8),
    marks: z.number().positive().max(100).default(1),
    difficulty: z.enum(['easy', 'medium', 'hard']).nullable().optional(),
    tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  })
  .refine(
    (q) => q.correct.every((i) => i < q.options.length),
    'A correct answer is not one of the options',
  )
  .refine((q) => new Set(q.correct).size === q.correct.length, 'A correct answer appears twice');

const testFields = z.object({
  title: text(120),
  instructions: optText(2000),
  opensAt: z.coerce.date(),
  closesAt: z.coerce.date(),
  durationMinutes: z.number().int().min(1).max(600),
  shuffle: z.boolean().default(true),
  negativeMarking: z.number().min(0).max(1).default(0),
  showScore: z.enum(['after_submit', 'after_close', 'never']).default('after_submit'),
  componentId: uuid.nullable().optional(),
  questions: z
    .array(z.object({ questionId: uuid, marks: z.number().positive().max(100).optional() }))
    .max(200)
    .default([]),
});

type TestRow = Awaited<ReturnType<OnlineTestsController['loadTest']>>;
type AttemptRow = {
  id: string;
  test_id: string;
  student_id: string;
  started_at: Date;
  deadline_at: Date;
  submitted_at: Date | null;
  question_order: string[];
  answers: Record<string, string[]>;
  score: string | null;
  max_score: string | null;
  result: Record<string, unknown> | null;
  graded_at: Date | null;
};

/**
 * MCQ question bank, online tests and auto-graded attempts (ADR 0009 §7). The module is
 * `online_tests`, so the plan check (Growth and above) runs before any of this.
 */
@Controller('v1')
export class OnlineTestsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly svc: AssessmentService,
  ) {}

  private async subjectDept(trx: TenantTrx, subjectId: string) {
    const s = await trx
      .selectFrom('app.subject')
      .select('department_id')
      .where('id', '=', subjectId)
      .executeTakeFirst();
    if (!s) throw notFound('Subject');
    return s.department_id;
  }

  // ---------------------------------------------------------------- question bank

  @Get('questions')
  @RequirePermission(P.TESTS_MANAGE)
  async questions(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ subjectId: uuid.optional(), groupId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let query = trx
        .selectFrom('app.question as q')
        .innerJoin('app.subject as s', 's.id', 'q.subject_id')
        .selectAll('q')
        .select(['s.name as subject_name', 's.department_id'])
        .where('q.archived_at', 'is', null)
        .orderBy('q.created_at', 'desc')
        .limit(1000);
      if (f.subjectId) query = query.where('q.subject_id', '=', f.subjectId);
      if (f.groupId)
        query = query.where(
          'q.group_id',
          'in',
          tree.chain(f.groupId).map((g) => g.id),
        );
      const rows = (await query.execute()).filter((r) =>
        this.authz.can(
          ctx,
          P.TESTS_MANAGE,
          this.svc.sheetTarget(tree, r.group_id, r.subject_id, r.department_id),
        ),
      );
      return {
        questions: rows.map((r) => ({
          id: r.id,
          groupId: r.group_id,
          groupName: tree.displayName(r.group_id),
          subjectId: r.subject_id,
          subjectName: r.subject_name,
          text: r.text,
          options: r.options,
          correct: r.correct,
          marks: Number(r.marks),
          difficulty: r.difficulty,
          tags: r.tags,
        })),
      };
    });
  }

  @Post('questions')
  @RequirePermission(P.TESTS_MANAGE)
  async createQuestion(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(questionFields, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      this.authz.authorize(
        ctx,
        P.TESTS_MANAGE,
        this.svc.sheetTarget(tree, g.id, b.subjectId, await this.subjectDept(trx, b.subjectId)),
      );
      const r = await trx
        .insertInto('app.question')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: g.branch_id,
          group_id: g.id,
          subject_id: b.subjectId,
          text: b.text,
          options: JSON.stringify(b.options.map((t, i) => ({ id: OPTION_IDS[i]!, text: t }))),
          correct: b.correct.map((i) => OPTION_IDS[i]!),
          marks: b.marks,
          difficulty: b.difficulty ?? null,
          tags: b.tags,
          created_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { id: r.id };
    });
  }

  @Patch('questions/:questionId')
  @RequirePermission(P.TESTS_MANAGE)
  async updateQuestion(
    @Param('questionId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const questionId = parse(uuid, id);
    const b = parse(questionFields, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const q = await this.loadQuestion(ctx, trx, tree, questionId);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      this.authz.authorize(
        ctx,
        P.TESTS_MANAGE,
        this.svc.sheetTarget(tree, g.id, b.subjectId, await this.subjectDept(trx, b.subjectId)),
      );
      // Published tests keep their own copy of the question (ADR 0009 §7).
      await trx
        .updateTable('app.question')
        .set({
          branch_id: g.branch_id,
          group_id: g.id,
          subject_id: b.subjectId,
          text: b.text,
          options: JSON.stringify(b.options.map((t, i) => ({ id: OPTION_IDS[i]!, text: t }))),
          correct: b.correct.map((i) => OPTION_IDS[i]!),
          marks: b.marks,
          difficulty: b.difficulty ?? null,
          tags: b.tags,
          updated_at: new Date(),
        })
        .where('id', '=', q.id)
        .execute();
      return { id: q.id };
    });
  }

  @Delete('questions/:questionId')
  @RequirePermission(P.TESTS_MANAGE)
  async deleteQuestion(@Param('questionId') id: string, @Ctx() ctx: RequestContext) {
    const questionId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const q = await this.loadQuestion(ctx, trx, tree, questionId);
      const used = await trx
        .selectFrom('app.online_test_question')
        .select('test_id')
        .where('question_id', '=', q.id)
        .limit(1)
        .executeTakeFirst();
      if (used)
        await trx
          .updateTable('app.question')
          .set({ archived_at: new Date() })
          .where('id', '=', q.id)
          .execute();
      else await trx.deleteFrom('app.question').where('id', '=', q.id).execute();
      return { ok: true, archived: !!used };
    });
  }

  private async loadQuestion(ctx: RequestContext, trx: TenantTrx, tree: GroupTree, id: string) {
    const q = await trx
      .selectFrom('app.question as q')
      .innerJoin('app.subject as s', 's.id', 'q.subject_id')
      .selectAll('q')
      .select('s.department_id')
      .where('q.id', '=', id)
      .executeTakeFirst();
    if (!q) throw notFound('Question');
    this.authz.authorize(
      ctx,
      P.TESTS_MANAGE,
      this.svc.sheetTarget(tree, q.group_id, q.subject_id, q.department_id),
    );
    return q;
  }

  // ---------------------------------------------------------------- tests (staff)

  async loadTest(trx: TenantTrx, id: string, lock = false) {
    let q = trx
      .selectFrom('app.online_test as t')
      .innerJoin('app.subject as s', 's.id', 't.subject_id')
      .selectAll('t')
      .select(['s.name as subject_name', 's.department_id'])
      .where('t.id', '=', id);
    if (lock) q = q.forUpdate();
    const t = await q.executeTakeFirst();
    if (!t) throw notFound('Test');
    return t;
  }

  private manageTarget(
    tree: GroupTree,
    t: { group_id: string; subject_id: string; department_id: string | null },
  ) {
    return this.svc.sheetTarget(tree, t.group_id, t.subject_id, t.department_id);
  }

  /** Students take a test through their own group (self scope matches the test's group). */
  private takeTarget(tree: GroupTree, t: { group_id: string }) {
    return tree.target(t.group_id);
  }

  @Get('online-tests/mine')
  @RequirePermission(P.TESTS_TAKE)
  async mine(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const students = await this.myStudents(ctx, trx);
      if (!students.length) return { tests: [] };
      const groups = [...new Set(students.flatMap((s) => tree.chain(s.group_id).map((g) => g.id)))];
      const tests = await trx
        .selectFrom('app.online_test as t')
        .innerJoin('app.subject as s', 's.id', 't.subject_id')
        .selectAll('t')
        .select('s.name as subject_name')
        .where('t.status', '=', 'published')
        .where('t.group_id', 'in', groups)
        .orderBy('t.opens_at', 'desc')
        .limit(200)
        .execute();
      const visible = tests.filter((t) =>
        this.authz.can(ctx, P.TESTS_TAKE, this.takeTarget(tree, t)),
      );
      const attempts = visible.length
        ? await trx
            .selectFrom('app.online_test_attempt')
            .selectAll()
            .where(
              'test_id',
              'in',
              visible.map((t) => t.id),
            )
            .where(
              'student_id',
              'in',
              students.map((s) => s.id),
            )
            .execute()
        : [];
      const now = new Date();
      const out = [];
      for (const t of visible) {
        let a = attempts.find((x) => x.test_id === t.id) as AttemptRow | undefined;
        if (a) a = await this.finalise(trx, t, a);
        out.push({
          id: t.id,
          title: t.title,
          subjectName: t.subject_name,
          groupName: tree.displayName(t.group_id),
          opensAt: t.opens_at,
          closesAt: t.closes_at,
          durationMinutes: t.duration_minutes,
          state: !a
            ? now < t.opens_at
              ? 'upcoming'
              : now >= t.closes_at
                ? 'missed'
                : 'open'
            : a.graded_at
              ? 'submitted'
              : 'in_progress',
          ...this.scoreView(t, a ?? null),
        });
      }
      return { tests: out };
    });
  }

  @Get('online-tests')
  @RequirePermission(P.TESTS_MANAGE)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ groupId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let query = trx
        .selectFrom('app.online_test as t')
        .innerJoin('app.subject as s', 's.id', 't.subject_id')
        .selectAll('t')
        .select(['s.name as subject_name', 's.department_id'])
        .orderBy('t.opens_at', 'desc')
        .limit(500);
      if (f.groupId) query = query.where('t.group_id', '=', f.groupId);
      const rows = (await query.execute()).filter((t) =>
        this.authz.can(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t)),
      );
      const counts = rows.length
        ? await trx
            .selectFrom('app.online_test_attempt')
            .select(['test_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where(
              'test_id',
              'in',
              rows.map((r) => r.id),
            )
            .groupBy('test_id')
            .execute()
        : [];
      return {
        tests: rows.map((t) => ({
          ...this.testView(tree, t),
          attempts: Number(counts.find((c) => c.test_id === t.id)?.n ?? 0),
        })),
      };
    });
  }

  @Post('online-tests')
  @RequirePermission(P.TESTS_MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(testFields.extend({ groupId: uuid, subjectId: uuid }), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw notFound('Group');
      const dept = await this.subjectDept(trx, b.subjectId);
      this.authz.authorize(
        ctx,
        P.TESTS_MANAGE,
        this.svc.sheetTarget(tree, g.id, b.subjectId, dept),
      );
      this.checkWindow(b);
      await this.checkComponent(trx, tree, g.id, b.subjectId, b.componentId ?? null);
      const t = await trx
        .insertInto('app.online_test')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: g.branch_id,
          group_id: g.id,
          subject_id: b.subjectId,
          title: b.title,
          instructions: b.instructions ?? null,
          opens_at: b.opensAt,
          closes_at: b.closesAt,
          duration_minutes: b.durationMinutes,
          shuffle: b.shuffle,
          negative_marking: b.negativeMarking,
          show_score: b.showScore,
          component_id: b.componentId ?? null,
          created_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.setQuestions(ctx, trx, tree, t.id, g.id, b.subjectId, b.questions);
      await this.audit.record(
        trx,
        ctx,
        'online_test.created',
        { type: 'online_test', id: t.id },
        { title: b.title },
      );
      return this.detail(trx, tree, await this.loadTest(trx, t.id));
    });
  }

  @Get('online-tests/:testId')
  @RequirePermission(P.TESTS_MANAGE)
  async get(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      return this.detail(trx, tree, t);
    });
  }

  @Patch('online-tests/:testId')
  @RequirePermission(P.TESTS_MANAGE)
  async update(@Param('testId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    const b = parse(testFields.partial(), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId, true);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      if (t.status === 'published') {
        // Only the window's end and score visibility may change once students can start.
        const allowed = new Set(['closesAt', 'showScore']);
        if (Object.keys(b).some((k) => !allowed.has(k)))
          throw conflict(
            'published',
            'A published test can only have its closing time or score visibility changed',
          );
      }
      const merged = {
        opensAt: b.opensAt ?? t.opens_at,
        closesAt: b.closesAt ?? t.closes_at,
      };
      this.checkWindow(merged);
      if (b.componentId !== undefined)
        await this.checkComponent(trx, tree, t.group_id, t.subject_id, b.componentId);
      await trx
        .updateTable('app.online_test')
        .set({
          ...(b.title ? { title: b.title } : {}),
          ...(b.instructions !== undefined ? { instructions: b.instructions } : {}),
          opens_at: merged.opensAt,
          closes_at: merged.closesAt,
          ...(b.durationMinutes ? { duration_minutes: b.durationMinutes } : {}),
          ...(b.shuffle !== undefined ? { shuffle: b.shuffle } : {}),
          ...(b.negativeMarking !== undefined ? { negative_marking: b.negativeMarking } : {}),
          ...(b.showScore ? { show_score: b.showScore } : {}),
          ...(b.componentId !== undefined ? { component_id: b.componentId } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', t.id)
        .execute();
      if (b.questions && t.status === 'draft')
        await this.setQuestions(ctx, trx, tree, t.id, t.group_id, t.subject_id, b.questions);
      return this.detail(trx, tree, await this.loadTest(trx, t.id));
    });
  }

  @Delete('online-tests/:testId')
  @RequirePermission(P.TESTS_MANAGE)
  async remove(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId, true);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      const a = await trx
        .selectFrom('app.online_test_attempt')
        .select('id')
        .where('test_id', '=', t.id)
        .limit(1)
        .executeTakeFirst();
      if (a) throw conflict('has_attempts', 'Students have taken this test');
      await trx.deleteFrom('app.online_test').where('id', '=', t.id).execute();
      await this.audit.record(
        trx,
        ctx,
        'online_test.deleted',
        { type: 'online_test', id: t.id },
        { title: t.title },
      );
      return { ok: true };
    });
  }

  /** Copies the questions into the test, so bank edits never change a live test. */
  @Post('online-tests/:testId/publish')
  @RequirePermission(P.TESTS_MANAGE)
  async publish(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId, true);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      if (t.status === 'published') throw conflict('published', 'This test is already published');
      if (t.closes_at <= new Date())
        throw badRequest('closes_in_past', 'The test closes in the past');
      const items = await trx
        .selectFrom('app.online_test_question as tq')
        .innerJoin('app.question as q', 'q.id', 'tq.question_id')
        .select(['tq.question_id', 'q.text', 'q.options', 'q.correct'])
        .where('tq.test_id', '=', t.id)
        .execute();
      if (!items.length) throw badRequest('no_questions', 'Add at least one question');
      for (const i of items) {
        const snapshot: QuestionSnapshot = {
          text: i.text,
          options: i.options,
          correct: i.correct,
          multiple: i.correct.length > 1,
        };
        await trx
          .updateTable('app.online_test_question')
          .set({ snapshot: JSON.stringify(snapshot) })
          .where('test_id', '=', t.id)
          .where('question_id', '=', i.question_id)
          .execute();
      }
      await trx
        .updateTable('app.online_test')
        .set({ status: 'published', published_at: new Date(), updated_at: new Date() })
        .where('id', '=', t.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'online_test.published',
        { type: 'online_test', id: t.id },
        { questions: items.length },
      );
      return this.detail(trx, tree, await this.loadTest(trx, t.id));
    });
  }

  /** Every student of the test's group with their attempt; overdue attempts are graded now. */
  @Get('online-tests/:testId/attempts')
  @RequirePermission(P.TESTS_MANAGE)
  async attempts(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      const students = await trx
        .selectFrom('app.student')
        .select(['id', 'full_name', 'roll_no', 'group_id'])
        .where('group_id', 'in', tree.descendants(t.group_id))
        .where('status', '=', 'active')
        .orderBy('group_id')
        .orderBy('full_name')
        .execute();
      const rows = (await trx
        .selectFrom('app.online_test_attempt')
        .selectAll()
        .where('test_id', '=', t.id)
        .execute()) as AttemptRow[];
      const by = new Map<string, AttemptRow>();
      for (const a of rows) by.set(a.student_id, await this.finalise(trx, t, a));
      return {
        students: students.map((s) => {
          const a = by.get(s.id);
          return {
            studentId: s.id,
            name: s.full_name,
            rollNo: s.roll_no,
            groupName: tree.displayName(s.group_id),
            state: !a ? 'not_started' : a.graded_at ? 'submitted' : 'in_progress',
            startedAt: a?.started_at ?? null,
            submittedAt: a?.submitted_at ?? null,
            score: a?.score === null || a?.score === undefined ? null : Number(a.score),
            maxScore:
              a?.max_score === null || a?.max_score === undefined ? null : Number(a.max_score),
          };
        }),
      };
    });
  }

  /** Scores scaled to the linked paper's maximum, through normal mark entry (ADR 0009 §7). */
  @Post('online-tests/:testId/copy-to-marks')
  @RequirePermission(P.TESTS_MANAGE)
  async copyToMarks(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const t = await this.loadTest(trx, testId);
      this.authz.authorize(ctx, P.TESTS_MANAGE, this.manageTarget(tree, t));
      if (!t.component_id)
        throw badRequest('no_component', 'Link the test to an assessment paper first');
      const comp = await this.svc.component(trx, t.component_id);
      const assessment = await this.svc.assessment(trx, comp.assessment_id);
      const rows = (await trx
        .selectFrom('app.online_test_attempt')
        .selectAll()
        .where('test_id', '=', t.id)
        .execute()) as AttemptRow[];
      const graded: AttemptRow[] = [];
      for (const a of rows) {
        const f = await this.finalise(trx, t, a);
        if (f.graded_at) graded.push(f);
      }
      if (!graded.length) throw conflict('no_attempts', 'No graded attempts to copy');
      const students = await trx
        .selectFrom('app.student')
        .select(['id', 'group_id'])
        .where(
          'id',
          'in',
          graded.map((g) => g.student_id),
        )
        .where('status', '=', 'active')
        .execute();
      const sheetGroups = new Set(tree.descendants(assessment.group_id));
      const byGroup = new Map<string, { studentId: string; score: number; status: 'scored' }[]>();
      const max = Number(comp.max_marks);
      let skipped = 0;
      for (const s of students) {
        const a = graded.find((g) => g.student_id === s.id)!;
        if (!sheetGroups.has(s.group_id) || !Number(a.max_score)) {
          skipped++;
          continue;
        }
        const score = roundTo((Number(a.score) / Number(a.max_score)) * max, 2);
        byGroup.set(s.group_id, [
          ...(byGroup.get(s.group_id) ?? []),
          { studentId: s.id, score, status: 'scored' },
        ]);
      }
      let changed = 0;
      for (const [groupId, marks] of byGroup) {
        const r = await this.svc.saveMarks(ctx, trx, tree, {
          componentId: comp.id,
          groupId,
          marks,
        });
        changed += r.changed;
      }
      await this.audit.record(
        trx,
        ctx,
        'online_test.copied_to_marks',
        { type: 'online_test', id: t.id },
        {
          componentId: comp.id,
          changed,
        },
      );
      return { copied: graded.length - skipped, changed, skipped };
    });
  }

  // ---------------------------------------------------------------- taking a test (students)

  @Post('online-tests/:testId/start')
  @RequirePermission(P.TESTS_TAKE)
  async start(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const { t, student, tree } = await this.forStudent(ctx, trx, testId);
      const now = new Date();
      const existing = await this.attemptOf(trx, t.id, student.id, true);
      if (existing) return this.paper(trx, tree, t, await this.finalise(trx, t, existing));
      if (now < t.opens_at)
        throw new AppError(409, 'test_not_open', 'This test has not opened yet');
      if (now >= t.closes_at) throw new AppError(409, 'test_closed', 'This test has closed');
      const ids = (
        await trx
          .selectFrom('app.online_test_question')
          .select('question_id')
          .where('test_id', '=', t.id)
          .orderBy('position')
          .execute()
      ).map((q) => q.question_id);
      const deadline = new Date(
        Math.min(now.getTime() + t.duration_minutes * 60_000, t.closes_at.getTime()),
      );
      const a = await trx
        .insertInto('app.online_test_attempt')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          test_id: t.id,
          student_id: student.id,
          started_at: now,
          deadline_at: deadline,
          question_order: t.shuffle ? seededShuffle(ids, `${t.id}:${student.id}`) : ids,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'online_test.started',
        { type: 'online_test', id: t.id },
        { studentId: student.id },
      );
      return this.paper(trx, tree, t, a as AttemptRow);
    });
  }

  @Get('online-tests/:testId/attempt')
  @RequirePermission(P.TESTS_TAKE)
  async attempt(@Param('testId') id: string, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const { t, student, tree } = await this.forStudent(ctx, trx, testId);
      const a = await this.attemptOf(trx, t.id, student.id, true);
      if (!a) throw notFound('Attempt');
      return this.paper(trx, tree, t, await this.finalise(trx, t, a));
    });
  }

  /** Autosave; refused once the deadline has passed. */
  @Put('online-tests/:testId/answers')
  @RequirePermission(P.TESTS_TAKE)
  async answers(@Param('testId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    const b = parse(
      z.object({ answers: z.record(z.string(), z.array(z.string().max(2)).max(8)) }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const { t, student } = await this.forStudent(ctx, trx, testId);
      const a = await this.attemptOf(trx, t.id, student.id, true);
      if (!a) throw notFound('Attempt');
      // Graded on the next read (this request's transaction is rolled back by the error).
      if (a.submitted_at || new Date() >= a.deadline_at)
        throw new AppError(409, 'test_closed', 'Time is up; your answers were submitted');
      const merged = { ...a.answers, ...this.cleanAnswers(a, b.answers) };
      await trx
        .updateTable('app.online_test_attempt')
        .set({ answers: JSON.stringify(merged), updated_at: new Date() })
        .where('id', '=', a.id)
        .execute();
      return { saved: Object.keys(b.answers).length, deadlineAt: a.deadline_at };
    });
  }

  @Post('online-tests/:testId/submit')
  @RequirePermission(P.TESTS_TAKE)
  async submit(@Param('testId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const testId = parse(uuid, id);
    const b = parse(
      z.object({ answers: z.record(z.string(), z.array(z.string().max(2)).max(8)).optional() }),
      body ?? {},
    );
    return this.db.run(ctx, async (trx) => {
      const { t, student, tree } = await this.forStudent(ctx, trx, testId);
      const a = await this.attemptOf(trx, t.id, student.id, true);
      if (!a) throw notFound('Attempt');
      const now = new Date();
      if (!a.submitted_at && now < a.deadline_at) {
        const answers = b.answers
          ? { ...a.answers, ...this.cleanAnswers(a, b.answers) }
          : a.answers;
        await trx
          .updateTable('app.online_test_attempt')
          .set({ answers: JSON.stringify(answers), submitted_at: now, updated_at: now })
          .where('id', '=', a.id)
          .execute();
        a.answers = answers;
        a.submitted_at = now;
      }
      const done = await this.finalise(trx, t, a);
      await this.audit.record(
        trx,
        ctx,
        'online_test.submitted',
        { type: 'online_test', id: t.id },
        { studentId: student.id },
      );
      return this.paper(trx, tree, t, done);
    });
  }

  // ---------------------------------------------------------------- helpers

  /** Answers for questions in the attempt, with option ids that exist. */
  private cleanAnswers(a: AttemptRow, answers: Record<string, string[]>) {
    const out: Record<string, string[]> = {};
    for (const [qid, opts] of Object.entries(answers)) {
      if (!a.question_order.includes(qid))
        throw badRequest('unknown_question', 'An answer is for a question not in this test');
      out[qid] = [...new Set(opts.filter((o) => OPTION_IDS.includes(o)))];
    }
    return out;
  }

  private async myStudents(ctx: RequestContext, trx: TenantTrx) {
    const ids = requireMember(ctx).subject.studentIds;
    if (!ids.length) return [];
    return trx
      .selectFrom('app.student')
      .select(['id', 'group_id'])
      .where('id', 'in', [...ids])
      .where('status', '=', 'active')
      .execute();
  }

  /** The test, if published and in the caller's group, and the caller's student record for it. */
  private async forStudent(ctx: RequestContext, trx: TenantTrx, testId: string) {
    const tree = await this.people.tree(ctx, trx);
    const t = await this.loadTest(trx, testId);
    if (t.status !== 'published') throw notFound('Test');
    this.authz.authorize(ctx, P.TESTS_TAKE, this.takeTarget(tree, t));
    const student = (await this.myStudents(ctx, trx)).find((s) =>
      tree.chain(s.group_id).some((g) => g.id === t.group_id),
    );
    if (!student) throw forbidden();
    return { t, student, tree };
  }

  private async attemptOf(trx: TenantTrx, testId: string, studentId: string, lock = false) {
    let q = trx
      .selectFrom('app.online_test_attempt')
      .selectAll()
      .where('test_id', '=', testId)
      .where('student_id', '=', studentId);
    if (lock) q = q.forUpdate();
    return (await q.executeTakeFirst()) as AttemptRow | undefined;
  }

  /** Grades a submitted or overdue attempt once (lazy finalisation, ADR 0009 §7). */
  private async finalise(
    trx: TenantTrx,
    t: { id: string; negative_marking: string },
    a: AttemptRow,
  ): Promise<AttemptRow> {
    if (a.graded_at) return a;
    const now = new Date();
    if (!a.submitted_at && now < a.deadline_at) return a;
    const qs = await trx
      .selectFrom('app.online_test_question')
      .select(['question_id', 'marks', 'snapshot'])
      .where('test_id', '=', t.id)
      .execute();
    const r = scoreAttempt(
      qs.map((q) => ({
        id: q.question_id,
        marks: Number(q.marks),
        correct: q.snapshot?.correct ?? [],
      })),
      a.answers,
      Number(t.negative_marking),
    );
    const updated = await trx
      .updateTable('app.online_test_attempt')
      .set({
        score: r.score,
        max_score: r.max,
        result: JSON.stringify({ correct: r.correct, wrong: r.wrong, blank: r.blank }),
        graded_at: now,
        submitted_at: a.submitted_at ?? a.deadline_at,
        updated_at: now,
      })
      .where('id', '=', a.id)
      .where('graded_at', 'is', null)
      .returningAll()
      .executeTakeFirst();
    return (updated as AttemptRow | undefined) ?? a;
  }

  private scoreView(t: { show_score: string; closes_at: Date }, a: AttemptRow | null) {
    const closed = new Date() >= t.closes_at;
    const visible =
      !!a?.graded_at &&
      (t.show_score === 'after_submit' || (t.show_score === 'after_close' && closed));
    return {
      score: visible ? Number(a!.score) : null,
      maxScore: visible ? Number(a!.max_score) : null,
      scoreHiddenUntilClose: !!a?.graded_at && t.show_score === 'after_close' && !closed,
    };
  }

  /** The student's view: no correct answers until the test closes. */
  private async paper(trx: TenantTrx, tree: GroupTree, t: TestRow, a: AttemptRow) {
    const qs = await trx
      .selectFrom('app.online_test_question')
      .select(['question_id', 'marks', 'snapshot'])
      .where('test_id', '=', t.id)
      .execute();
    const by = new Map(qs.map((q) => [q.question_id, q]));
    const closed = new Date() >= t.closes_at;
    const review = closed && t.show_score !== 'never' && !!a.graded_at;
    return {
      test: {
        id: t.id,
        title: t.title,
        instructions: t.instructions,
        subjectName: t.subject_name,
        groupName: tree.displayName(t.group_id),
        closesAt: t.closes_at,
        negativeMarking: Number(t.negative_marking),
      },
      attempt: {
        startedAt: a.started_at,
        deadlineAt: a.deadline_at,
        submittedAt: a.submitted_at,
        state: a.graded_at ? 'submitted' : 'in_progress',
        ...this.scoreView(t, a),
        summary: review ? a.result : null,
      },
      questions: a.question_order.map((qid, i) => {
        const q = by.get(qid)!;
        const snap = q.snapshot!;
        return {
          id: qid,
          number: i + 1,
          text: snap.text,
          options: snap.options,
          multiple: snap.multiple,
          marks: Number(q.marks),
          answer: a.answers[qid] ?? [],
          ...(review ? { correct: snap.correct } : {}),
        };
      }),
    };
  }

  private checkWindow(b: { opensAt: Date; closesAt: Date }) {
    if (b.closesAt <= b.opensAt)
      throw badRequest('bad_window', 'The test must close after it opens');
  }

  private async checkComponent(
    trx: TenantTrx,
    tree: GroupTree,
    groupId: string,
    subjectId: string,
    componentId: string | null,
  ) {
    if (!componentId) return;
    const c = await this.svc.component(trx, componentId);
    if (c.subject_id !== subjectId)
      throw badRequest('component_subject', 'The paper is for a different subject');
    const a = await this.svc.assessment(trx, c.assessment_id);
    const related = new Set([
      ...tree.chain(groupId).map((g) => g.id),
      ...tree.descendants(groupId),
    ]);
    if (!related.has(a.group_id))
      throw badRequest('component_group', 'The paper is for a different class');
  }

  private async setQuestions(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    testId: string,
    groupId: string,
    subjectId: string,
    list: { questionId: string; marks?: number }[],
  ) {
    const ids = list.map((q) => q.questionId);
    if (new Set(ids).size !== ids.length)
      throw badRequest('duplicate_question', 'A question appears twice');
    const rows = ids.length
      ? await trx
          .selectFrom('app.question')
          .select(['id', 'subject_id', 'group_id', 'marks', 'archived_at'])
          .where('id', 'in', ids)
          .execute()
      : [];
    if (rows.length !== ids.length) throw notFound('Question');
    const chain = new Set([...tree.chain(groupId).map((g) => g.id), ...tree.descendants(groupId)]);
    for (const r of rows) {
      if (r.subject_id !== subjectId)
        throw badRequest('question_subject', 'A question is for a different subject');
      if (!chain.has(r.group_id))
        throw badRequest('question_group', 'A question is for a different class');
      if (r.archived_at)
        throw badRequest('question_archived', 'A question has been removed from the bank');
    }
    await trx.deleteFrom('app.online_test_question').where('test_id', '=', testId).execute();
    if (list.length)
      await trx
        .insertInto('app.online_test_question')
        .values(
          list.map((q, i) => ({
            tenant_id: requireTenant(ctx).tenantId,
            test_id: testId,
            question_id: q.questionId,
            position: i,
            marks: q.marks ?? Number(rows.find((r) => r.id === q.questionId)!.marks),
          })),
        )
        .execute();
  }

  private testView(tree: GroupTree, t: TestRow) {
    return {
      id: t.id,
      title: t.title,
      instructions: t.instructions,
      groupId: t.group_id,
      groupName: tree.displayName(t.group_id),
      subjectId: t.subject_id,
      subjectName: t.subject_name,
      opensAt: t.opens_at,
      closesAt: t.closes_at,
      durationMinutes: t.duration_minutes,
      shuffle: t.shuffle,
      negativeMarking: Number(t.negative_marking),
      showScore: t.show_score,
      status: t.status,
      componentId: t.component_id,
      publishedAt: t.published_at,
    };
  }

  private async detail(trx: TenantTrx, tree: GroupTree, t: TestRow) {
    const qs = await trx
      .selectFrom('app.online_test_question as tq')
      .innerJoin('app.question as q', 'q.id', 'tq.question_id')
      .select([
        'tq.question_id',
        'tq.position',
        'tq.marks',
        'tq.snapshot',
        'q.text',
        'q.options',
        'q.correct',
      ])
      .where('tq.test_id', '=', t.id)
      .orderBy('tq.position')
      .execute();
    return {
      ...this.testView(tree, t),
      questions: qs.map((q) => ({
        questionId: q.question_id,
        marks: Number(q.marks),
        text: q.snapshot?.text ?? q.text,
        options: q.snapshot?.options ?? q.options,
        correct: q.snapshot?.correct ?? q.correct,
      })),
      totalMarks: qs.reduce((s, q) => s + Number(q.marks), 0),
    };
  }
}
