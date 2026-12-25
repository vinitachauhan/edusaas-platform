import { randomUUID } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { Target } from '@edusaas/permissions';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { displayName, isoDateTime } from '../comms/comms-common';
import { UploadsService } from '../comms/uploads';
import { NotificationsService } from '../notifications/notifications.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const VIEW = 'lms.view';
const MANAGE = 'assignments.manage';
const SUBMIT = 'assignments.submit';
const MATERIALS = 'materials.manage';

type Assignment = {
  id: string;
  branch_id: string;
  group_id: string;
  subject_id: string;
  title: string;
  instructions: string | null;
  file_id: string | null;
  due_at: Date;
  max_marks: string | null;
  allow_late: boolean;
  status: 'draft' | 'published';
  created_by_user_id: string;
  author_name: string;
  published_at: Date | null;
};

const assignmentBody = z.object({
  groupId: uuid,
  subjectId: uuid,
  title: z.string().trim().min(1).max(200),
  instructions: z.string().trim().max(10000).nullable().optional(),
  dueAt: isoDateTime,
  maxMarks: z.number().positive().max(9999).nullable().optional(),
  allowLate: z.boolean().default(false),
  fileId: uuid.nullable().optional(),
});

/**
 * Homework and assignments with submission and grading, and the study material and
 * recordings library (ADR 0011 §8). Teachers act through `assignments.manage` over
 * the subject in the section; students submit their own work; parents follow along
 * with `lms.view` over their children.
 */
@Controller('v1')
export class LmsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly notifications: NotificationsService,
    private readonly uploads: UploadsService,
  ) {
    uploads.register('assignment', async (ctx, trx, ownerId) => {
      const a = await this.loadAssignment(trx, ownerId);
      if (!a) return false;
      const tree = await this.people.tree(ctx, trx);
      return (
        this.canTeach(ctx, tree, a) || (a.status === 'published' && this.canView(ctx, tree, a))
      );
    });
    uploads.register('submission', async (ctx, trx, ownerId) => {
      const s = await trx
        .selectFrom('app.assignment_submission')
        .select(['assignment_id', 'student_id'])
        .where('id', '=', ownerId)
        .executeTakeFirst();
      if (!s) return false;
      const a = await this.loadAssignment(trx, s.assignment_id);
      if (!a) return false;
      const tree = await this.people.tree(ctx, trx);
      return (
        this.canTeach(ctx, tree, a) ||
        this.authz.can(ctx, VIEW, {
          ...tree.target(a.group_id),
          studentId: s.student_id,
          subjectId: a.subject_id,
        })
      );
    });
    uploads.register('material', async (ctx, trx, ownerId) => {
      const m = await trx
        .selectFrom('app.material')
        .selectAll()
        .where('id', '=', ownerId)
        .executeTakeFirst();
      if (!m || m.archived_at) return false;
      const tree = await this.people.tree(ctx, trx);
      return this.materialVisible(ctx, tree, m);
    });
  }

  // ------------------------------------------------------------------ access

  private teachTarget(tree: GroupTree, groupId: string, subjectId: string): Target {
    return { ...tree.target(groupId), subjectId, studentId: NO_STUDENT };
  }

  private canTeach(
    ctx: RequestContext,
    tree: GroupTree,
    a: Pick<Assignment, 'group_id' | 'subject_id'>,
  ) {
    return (
      !!tree.get(a.group_id) &&
      this.authz.can(ctx, MANAGE, this.teachTarget(tree, a.group_id, a.subject_id))
    );
  }

  /** Students of the section see it (self), parents through their children, staff by scope. */
  private canView(
    ctx: RequestContext,
    tree: GroupTree,
    a: Pick<Assignment, 'group_id' | 'subject_id'>,
  ) {
    if (!tree.get(a.group_id)) return false;
    return this.authz.can(ctx, VIEW, { ...tree.target(a.group_id), subjectId: a.subject_id });
  }

  private loadAssignment(trx: TenantTrx, id: string) {
    return trx
      .selectFrom('app.assignment')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst() as Promise<Assignment | undefined>;
  }

  /** The caller's own students in the assignment's section: themselves, or their children. */
  private async myStudents(ctx: RequestContext, trx: TenantTrx, tree: GroupTree, groupId: string) {
    const s = requireMember(ctx).subject;
    const ids = [...new Set([...s.studentIds, ...s.childStudentIds])];
    if (!ids.length) return [];
    const rows = await trx
      .selectFrom('app.student')
      .select(['id', 'full_name', 'group_id'])
      .where('id', 'in', ids)
      .execute();
    return rows.filter(
      (r) =>
        tree.descendants(groupId).includes(r.group_id) ||
        tree.chain(r.group_id).some((g) => g.id === groupId),
    );
  }

  private view(
    ctx: RequestContext,
    tree: GroupTree,
    a: Assignment,
    subject: string,
    file: unknown,
  ) {
    return {
      id: a.id,
      groupId: a.group_id,
      group: tree.displayName(a.group_id),
      subjectId: a.subject_id,
      subject,
      title: a.title,
      instructions: a.instructions,
      dueAt: a.due_at,
      maxMarks: a.max_marks === null ? null : Number(a.max_marks),
      allowLate: a.allow_late,
      status: a.status,
      author: a.author_name,
      publishedAt: a.published_at,
      file,
      canManage: this.canTeach(ctx, tree, a),
    };
  }

  // ------------------------------------------------------------------ assignments

  @Get('assignments')
  @RequirePermission(VIEW)
  async list(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({
        groupId: uuid.optional(),
        subjectId: uuid.optional(),
        scope: z.enum(['all', 'upcoming', 'past']).default('all'),
      }),
      query,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let rq = trx
        .selectFrom('app.assignment as a')
        .innerJoin('app.subject as s', 's.id', 'a.subject_id')
        .selectAll('a')
        .select('s.name as subject')
        .orderBy('a.due_at', q.scope === 'past' ? 'desc' : 'asc')
        .limit(500);
      if (q.groupId)
        rq = rq.where(
          'a.group_id',
          'in',
          tree.get(q.groupId) ? tree.descendants(q.groupId) : [q.groupId],
        );
      if (q.subjectId) rq = rq.where('a.subject_id', '=', q.subjectId);
      if (q.scope === 'upcoming')
        rq = rq.where('a.due_at', '>=', new Date(Date.now() - 86_400_000));
      if (q.scope === 'past') rq = rq.where('a.due_at', '<', new Date());
      const rows = (await rq.execute()) as (Assignment & { subject: string })[];
      const shown = rows.filter(
        (a) =>
          this.canTeach(ctx, tree, a) || (a.status === 'published' && this.canView(ctx, tree, a)),
      );
      const ids = shown.map((a) => a.id);
      // Teachers see counts; students and parents see their own submission status.
      const counts = ids.length
        ? await trx
            .selectFrom('app.assignment_submission')
            .select(['assignment_id', 'status', sql<string>`count(*)`.as('n')])
            .where('assignment_id', 'in', ids)
            .groupBy(['assignment_id', 'status'])
            .execute()
        : [];
      const s = requireMember(ctx).subject;
      const mineIds = [...s.studentIds, ...s.childStudentIds];
      const mine =
        ids.length && mineIds.length
          ? await trx
              .selectFrom('app.assignment_submission')
              .select(['assignment_id', 'student_id', 'status', 'late', 'marks'])
              .where('assignment_id', 'in', ids)
              .where('student_id', 'in', mineIds)
              .execute()
          : [];
      return {
        canCreate: this.authz.holdsAnywhere(ctx, MANAGE),
        assignments: shown.map((a) => {
          const teach = this.canTeach(ctx, tree, a);
          const c = counts.filter((x) => x.assignment_id === a.id);
          return {
            ...this.view(ctx, tree, a, a.subject, null),
            ...(teach
              ? {
                  submitted: c
                    .filter((x) => x.status === 'submitted')
                    .reduce((n, x) => n + Number(x.n), 0),
                  graded: c
                    .filter((x) => x.status === 'graded')
                    .reduce((n, x) => n + Number(x.n), 0),
                  returned: c
                    .filter((x) => x.status === 'returned')
                    .reduce((n, x) => n + Number(x.n), 0),
                }
              : {}),
            mine: mine
              .filter((m) => m.assignment_id === a.id)
              .map((m) => ({
                studentId: m.student_id,
                status: m.status,
                late: m.late,
                marks: m.marks === null ? null : Number(m.marks),
              })),
          };
        }),
      };
    });
  }

  @Post('assignments')
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(assignmentBody, body);
    const tenantId = requireTenant(ctx).tenantId;
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = tree.get(b.groupId);
      if (!g) throw badRequest('unknown_group', 'That class or section does not exist');
      this.authz.authorize(ctx, MANAGE, this.teachTarget(tree, b.groupId, b.subjectId));
      const subject = await trx
        .selectFrom('app.subject')
        .select('id')
        .where('id', '=', b.subjectId)
        .executeTakeFirst();
      if (!subject) throw badRequest('unknown_subject', 'That subject does not exist');
      const assignmentId = randomUUID();
      if (b.fileId) await this.uploads.attach(ctx, trx, 'assignment', assignmentId, [b.fileId]);
      await trx
        .insertInto('app.assignment')
        .values({
          id: assignmentId,
          file_id: b.fileId ?? null,
          tenant_id: tenantId,
          branch_id: g.branch_id,
          group_id: b.groupId,
          subject_id: b.subjectId,
          title: b.title,
          instructions: b.instructions ?? null,
          due_at: new Date(b.dueAt),
          max_marks: b.maxMarks ?? null,
          allow_late: b.allowLate,
          created_by_user_id: userId,
          author_name: await displayName(trx, userId),
          updated_at: new Date(),
        })
        .execute();
      return { id: assignmentId, status: 'draft' };
    });
  }

  @Get('assignments/:homeworkId')
  @RequirePermission(VIEW)
  async get(@Param('homeworkId') homeworkId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, homeworkId);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, id);
      if (!a) throw notFound('Assignment');
      const teach = this.canTeach(ctx, tree, a);
      if (!teach && !(a.status === 'published' && this.canView(ctx, tree, a)))
        throw notFound('Assignment');
      const subject = (
        await trx
          .selectFrom('app.subject')
          .select('name')
          .where('id', '=', a.subject_id)
          .executeTakeFirstOrThrow()
      ).name;
      const mine = await this.myStudents(ctx, trx, tree, a.group_id);
      const subs = mine.length
        ? await trx
            .selectFrom('app.assignment_submission')
            .selectAll()
            .where('assignment_id', '=', id)
            .where(
              'student_id',
              'in',
              mine.map((m) => m.id),
            )
            .execute()
        : [];
      const files = await this.uploads.describe(trx, [a.file_id, ...subs.map((s) => s.file_id)]);
      const isStudent = requireMember(ctx).subject.studentIds;
      return {
        ...this.view(ctx, tree, a, subject, a.file_id ? (files.get(a.file_id) ?? null) : null),
        students: mine.map((m) => {
          const s = subs.find((x) => x.student_id === m.id);
          return {
            studentId: m.id,
            name: m.full_name,
            canSubmit: isStudent.includes(m.id) && this.submitOpen(a, s?.status),
            submission: s
              ? {
                  id: s.id,
                  body: s.body,
                  file: s.file_id ? (files.get(s.file_id) ?? null) : null,
                  submittedAt: s.submitted_at,
                  late: s.late,
                  status: s.status,
                  marks: s.marks === null ? null : Number(s.marks),
                  feedback: s.feedback,
                  gradedAt: s.graded_at,
                }
              : null,
          };
        }),
      };
    });
  }

  private submitOpen(a: Assignment, status?: string) {
    if (a.status !== 'published' || status === 'graded') return false;
    return a.allow_late || a.due_at.getTime() > Date.now();
  }

  @Patch('assignments/:homeworkId')
  @RequirePermission(MANAGE)
  async update(
    @Param('homeworkId') homeworkId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, homeworkId);
    const b = parse(assignmentBody.omit({ groupId: true, subjectId: true }).partial(), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, id);
      if (!a || !this.canTeach(ctx, tree, a)) throw notFound('Assignment');
      const set: Record<string, unknown> = {};
      if (b.title !== undefined) set.title = b.title;
      if (b.instructions !== undefined) set.instructions = b.instructions;
      if (b.dueAt !== undefined) set.due_at = new Date(b.dueAt);
      if (b.maxMarks !== undefined) set.max_marks = b.maxMarks;
      if (b.allowLate !== undefined) set.allow_late = b.allowLate;
      if (b.fileId !== undefined) {
        if (b.fileId) await this.uploads.attach(ctx, trx, 'assignment', id, [b.fileId]);
        set.file_id = b.fileId;
      }
      if (!Object.keys(set).length) return { id };
      await trx
        .updateTable('app.assignment')
        .set({ ...set, updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      return { id };
    });
  }

  @Post('assignments/:homeworkId/publish')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  async publish(@Param('homeworkId') homeworkId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, homeworkId);
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, id);
      if (!a || !this.canTeach(ctx, tree, a)) throw notFound('Assignment');
      if (a.status === 'published') return { id, status: 'published', notified: 0 };
      await trx
        .updateTable('app.assignment')
        .set({ status: 'published', published_at: new Date(), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      const subject = (
        await trx
          .selectFrom('app.subject')
          .select('name')
          .where('id', '=', a.subject_id)
          .executeTakeFirstOrThrow()
      ).name;
      const students = await trx
        .selectFrom('app.student')
        .select(['id', 'membership_id'])
        .where('group_id', 'in', tree.descendants(a.group_id))
        .execute();
      const due = new Intl.DateTimeFormat('en-GB', {
        timeZone: tenant.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(a.due_at);
      const params = { title: a.title, subject, due, assignmentId: id, organisation: tenant.name };
      const items: Parameters<NotificationsService['queueForMembers']>[2][number][] = students
        .filter((s) => s.membership_id)
        .map((s) => ({
          membershipId: s.membership_id,
          studentId: s.id,
          kind: 'assignment_published' as const,
          params,
          dedupeKey: `hw:${id}`,
          channels: ['in_app', 'push'] as const,
        }));
      if (students.length) {
        const parents = await trx
          .selectFrom('app.student_guardian as sg')
          .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
          .select(['g.id', 'g.membership_id', 'sg.student_id'])
          .where(
            'sg.student_id',
            'in',
            students.map((s) => s.id),
          )
          .where('g.membership_id', 'is not', null)
          .execute();
        for (const p of parents)
          items.push({
            membershipId: p.membership_id,
            guardianId: p.id,
            studentId: p.student_id,
            kind: 'assignment_published',
            params,
            dedupeKey: `hw:${id}:${p.student_id}`,
            channels: ['in_app', 'push'],
          });
      }
      const notified = await this.notifications.queueForMembers(trx, tenant.tenantId, items);
      await this.audit.record(
        trx,
        ctx,
        'assignment.published',
        { type: 'assignment', id },
        { groupId: a.group_id },
      );
      return { id, status: 'published', notified };
    });
    this.notifications.kick(tenant.tenantId);
    return out;
  }

  // ------------------------------------------------------------------ submissions

  @Post('assignments/:homeworkId/submit')
  @RequirePermission(SUBMIT)
  async submit(
    @Param('homeworkId') homeworkId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, homeworkId);
    const b = parse(
      z.object({
        body: z.string().trim().max(10000).nullable().optional(),
        fileId: uuid.nullable().optional(),
      }),
      body,
    );
    if (!b.body && !b.fileId) throw badRequest('empty', 'Write an answer or attach a file');
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, id);
      if (!a || a.status !== 'published' || !this.canView(ctx, tree, a))
        throw notFound('Assignment');
      const me = (await this.myStudents(ctx, trx, tree, a.group_id)).find((s) =>
        requireMember(ctx).subject.studentIds.includes(s.id),
      );
      if (!me) throw forbidden('Only students of this class submit');
      this.authz.authorize(ctx, SUBMIT, { studentId: me.id });
      const existing = await trx
        .selectFrom('app.assignment_submission')
        .selectAll()
        .where('assignment_id', '=', id)
        .where('student_id', '=', me.id)
        .executeTakeFirst();
      if (existing?.status === 'graded')
        throw conflict('already_graded', 'This work has been graded');
      const now = new Date();
      const late = now > a.due_at;
      if (late && !a.allow_late)
        throw conflict('past_due', 'The due time has passed and late work is not accepted');
      const subId = existing?.id ?? randomUUID();
      if (b.fileId) await this.uploads.attach(ctx, trx, 'submission', subId, [b.fileId]);
      const values = {
        body: b.body ?? null,
        file_id: b.fileId ?? null,
        submitted_at: now,
        late,
        status: 'submitted' as const,
        marks: null,
        feedback: null,
        graded_by_user_id: null,
        graded_at: null,
      };
      if (existing)
        await trx
          .updateTable('app.assignment_submission')
          .set(values)
          .where('id', '=', subId)
          .execute();
      else
        await trx
          .insertInto('app.assignment_submission')
          .values({
            id: subId,
            tenant_id: tenantId,
            assignment_id: id,
            student_id: me.id,
            ...values,
          })
          .execute();
      return { id: subId, late, status: 'submitted' };
    });
  }

  @Get('assignments/:homeworkId/submissions')
  @RequirePermission(MANAGE)
  async submissions(@Param('homeworkId') homeworkId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, homeworkId);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, id);
      if (!a || !this.canTeach(ctx, tree, a)) throw notFound('Assignment');
      const students = await trx
        .selectFrom('app.student')
        .select(['id', 'full_name', 'admission_no', 'group_id'])
        .where('group_id', 'in', tree.descendants(a.group_id))
        .orderBy('full_name')
        .execute();
      const subs = await trx
        .selectFrom('app.assignment_submission')
        .selectAll()
        .where('assignment_id', '=', id)
        .execute();
      const files = await this.uploads.describe(
        trx,
        subs.map((s) => s.file_id),
      );
      return {
        maxMarks: a.max_marks === null ? null : Number(a.max_marks),
        students: students.map((st) => {
          const s = subs.find((x) => x.student_id === st.id);
          return {
            studentId: st.id,
            name: st.full_name,
            admissionNo: st.admission_no,
            submission: s
              ? {
                  id: s.id,
                  body: s.body,
                  file: s.file_id ? (files.get(s.file_id) ?? null) : null,
                  submittedAt: s.submitted_at,
                  late: s.late,
                  status: s.status,
                  marks: s.marks === null ? null : Number(s.marks),
                  feedback: s.feedback,
                }
              : null,
          };
        }),
      };
    });
  }

  @Post('submissions/:submissionId/grade')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  async grade(
    @Param('submissionId') submissionId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, submissionId);
    const b = parse(
      z.object({
        action: z.enum(['grade', 'return']),
        marks: z.number().min(0).max(9999).nullable().optional(),
        feedback: z.string().trim().max(2000).nullable().optional(),
      }),
      body,
    );
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const s = await trx
        .selectFrom('app.assignment_submission')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!s) throw notFound('Submission');
      const tree = await this.people.tree(ctx, trx);
      const a = await this.loadAssignment(trx, s.assignment_id);
      if (!a || !this.canTeach(ctx, tree, a)) throw notFound('Submission');
      if (b.action === 'grade' && a.max_marks !== null) {
        if (b.marks === null || b.marks === undefined)
          throw badRequest('marks_required', 'Enter the marks');
        if (b.marks > Number(a.max_marks))
          throw badRequest('marks_too_high', `Marks can be at most ${Number(a.max_marks)}`);
      }
      if (b.action === 'return' && !b.feedback)
        throw badRequest('feedback_required', 'Say what to redo');
      await trx
        .updateTable('app.assignment_submission')
        .set({
          status: b.action === 'grade' ? 'graded' : 'returned',
          marks: b.action === 'grade' ? (b.marks ?? null) : null,
          feedback: b.feedback ?? null,
          graded_by_user_id: requireSession(ctx).userId,
          graded_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      const student = await trx
        .selectFrom('app.student')
        .select('membership_id')
        .where('id', '=', s.student_id)
        .executeTakeFirstOrThrow();
      const subject = (
        await trx
          .selectFrom('app.subject')
          .select('name')
          .where('id', '=', a.subject_id)
          .executeTakeFirstOrThrow()
      ).name;
      if (student.membership_id)
        await this.notifications.queueForMembers(trx, tenant.tenantId, [
          {
            membershipId: student.membership_id,
            studentId: s.student_id,
            kind: b.action === 'grade' ? 'assignment_graded' : 'assignment_returned',
            params: { title: a.title, subject, assignmentId: a.id },
            dedupeKey: `hwgrade:${id}:${Date.now()}`,
            channels: ['in_app', 'push'],
          },
        ]);
      return { id, status: b.action === 'grade' ? 'graded' : 'returned' };
    });
    this.notifications.kick(tenant.tenantId);
    return out;
  }

  // ------------------------------------------------------------------ library

  private materialVisible(
    ctx: RequestContext,
    tree: GroupTree,
    m: { branch_id: string; group_id: string | null; subject_id: string },
  ) {
    if (m.group_id) {
      if (!tree.get(m.group_id)) return false;
      return tree
        .descendants(m.group_id)
        .some((g) => this.authz.can(ctx, VIEW, { ...tree.target(g), subjectId: m.subject_id }));
    }
    if (
      this.authz.can(ctx, VIEW, {
        branchId: m.branch_id,
        subjectId: m.subject_id,
        studentId: NO_STUDENT,
      })
    )
      return true;
    const s = requireMember(ctx).subject;
    return [...s.enrolledGroupIds, ...s.childGroupIds].some(
      (g) =>
        tree.get(g)?.branch_id === m.branch_id &&
        this.authz.can(ctx, VIEW, { ...tree.target(g), subjectId: m.subject_id }),
    );
  }

  private materialTarget(
    tree: GroupTree,
    branchId: string,
    groupId: string | null,
    subjectId: string,
  ): Target {
    return groupId
      ? { ...tree.target(groupId), subjectId, studentId: NO_STUDENT }
      : { branchId, subjectId, studentId: NO_STUDENT };
  }

  @Get('materials')
  @RequirePermission(VIEW)
  async materials(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ subjectId: uuid.optional(), groupId: uuid.optional() }), query);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let rq = trx
        .selectFrom('app.material as m')
        .innerJoin('app.subject as s', 's.id', 'm.subject_id')
        .selectAll('m')
        .select('s.name as subject')
        .where('m.archived_at', 'is', null)
        .orderBy('m.created_at', 'desc')
        .limit(500);
      if (q.subjectId) rq = rq.where('m.subject_id', '=', q.subjectId);
      if (q.groupId && tree.get(q.groupId)) {
        const chain = tree.chain(q.groupId).map((g) => g.id);
        rq = rq.where((eb) => eb.or([eb('m.group_id', 'in', chain), eb('m.group_id', 'is', null)]));
      }
      const rows = await rq.execute();
      const shown = rows.filter((m) => this.materialVisible(ctx, tree, m));
      const files = await this.uploads.describe(
        trx,
        shown.map((m) => m.file_id),
      );
      return {
        canAdd: this.authz.holdsAnywhere(ctx, MATERIALS),
        materials: shown.map((m) => ({
          id: m.id,
          title: m.title,
          description: m.description,
          kind: m.kind,
          url: m.url,
          file: m.file_id ? (files.get(m.file_id) ?? null) : null,
          subjectId: m.subject_id,
          subject: m.subject,
          groupId: m.group_id,
          group: m.group_id ? tree.displayName(m.group_id) : null,
          author: m.author_name,
          createdAt: m.created_at,
          canManage: this.authz.can(
            ctx,
            MATERIALS,
            this.materialTarget(tree, m.branch_id, m.group_id, m.subject_id),
          ),
        })),
      };
    });
  }

  @Post('materials')
  @RequirePermission(MATERIALS)
  async addMaterial(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        subjectId: uuid,
        branchId: uuid.optional(),
        groupId: uuid.nullable().optional(),
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().max(2000).nullable().optional(),
        url: z
          .string()
          .url()
          .max(2000)
          .refine((u) => u.startsWith('https://'), 'Use an https:// link')
          .optional(),
        fileId: uuid.optional(),
      }),
      body,
    );
    if (!!b.url === !!b.fileId) throw badRequest('file_or_link', 'Attach a file or give a link');
    const tenantId = requireTenant(ctx).tenantId;
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const g = b.groupId ? tree.get(b.groupId) : null;
      if (b.groupId && !g) throw badRequest('unknown_group', 'That class does not exist');
      const branchId = g?.branch_id ?? b.branchId;
      if (!branchId) throw badRequest('branch_required', 'Choose a class or a branch');
      this.authz.authorize(
        ctx,
        MATERIALS,
        this.materialTarget(tree, branchId, b.groupId ?? null, b.subjectId),
      );
      const id = randomUUID();
      if (b.fileId) await this.uploads.attach(ctx, trx, 'material', id, [b.fileId]);
      await trx
        .insertInto('app.material')
        .values({
          id,
          tenant_id: tenantId,
          branch_id: branchId,
          group_id: b.groupId ?? null,
          subject_id: b.subjectId,
          title: b.title,
          description: b.description ?? null,
          kind: b.fileId ? 'file' : 'link',
          url: b.url ?? null,
          file_id: b.fileId ?? null,
          created_by_user_id: userId,
          author_name: await displayName(trx, userId),
        })
        .execute();
      return { id };
    });
  }

  @Post('materials/:materialId/archive')
  @HttpCode(200)
  @RequirePermission(MATERIALS)
  async archive(@Param('materialId') materialId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, materialId);
    return this.db.run(ctx, async (trx) => {
      const m = await trx
        .selectFrom('app.material')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!m) throw notFound('Material');
      const tree = await this.people.tree(ctx, trx);
      this.authz.authorize(
        ctx,
        MATERIALS,
        this.materialTarget(tree, m.branch_id, m.group_id, m.subject_id),
      );
      await trx
        .updateTable('app.material')
        .set({ archived_at: new Date() })
        .where('id', '=', id)
        .execute();
      return { archived: true };
    });
  }

  /** Period recordings (Phase 6) for a subject in the sections the viewer can see. */
  @Get('library/recordings')
  @RequirePermission(VIEW)
  async recordings(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ subjectId: uuid, groupId: uuid.optional() }), query);
    if (!this.authz.hasFeature(ctx, 'class_recordings'))
      return { available: false, recordings: [] };
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let rq = trx
        .selectFrom('app.recording as r')
        .innerJoin('app.attendance_session as s', 's.id', 'r.session_id')
        .select([
          'r.id',
          'r.kind',
          'r.filename',
          'r.created_at',
          's.id as session_id',
          's.group_id',
          's.subject_id',
          sql<string>`to_char(s.on_date, 'YYYY-MM-DD')`.as('on_date'),
        ])
        .where('s.subject_id', '=', q.subjectId)
        .orderBy('s.on_date', 'desc')
        .limit(300);
      if (q.groupId && tree.get(q.groupId))
        rq = rq.where('s.group_id', 'in', tree.descendants(q.groupId));
      const rows = await rq.execute();
      const shown = rows.filter(
        (r) =>
          tree.get(r.group_id) &&
          (this.authz.can(ctx, 'recordings.view', {
            ...tree.target(r.group_id),
            subjectId: r.subject_id,
          }) ||
            this.authz.can(ctx, 'attendance.view', {
              ...tree.target(r.group_id),
              subjectId: r.subject_id,
              studentId: NO_STUDENT,
            })),
      );
      return {
        available: true,
        recordings: shown.map((r) => ({
          id: r.id,
          sessionId: r.session_id,
          kind: r.kind,
          filename: r.filename,
          date: r.on_date,
          group: tree.displayName(r.group_id),
          createdAt: r.created_at,
        })),
      };
    });
  }
}
