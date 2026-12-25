import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { type MarkStatus, validScore, zonedTimeToUtc } from '@edusaas/domain';
import type { SheetStatusValue } from '@edusaas/db';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { NO_STUDENT } from '../attendance/attendance.service';
import type { GroupTree } from '../org/group-tree';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** Permission keys (packages/permissions catalogue, ADR 0009 §9). */
export const P = {
  VIEW: 'assessments.view',
  MANAGE: 'assessments.manage',
  ENTER: 'marks.enter',
  MODERATE: 'marks.moderate',
  APPROVE: 'marks.approve',
  EDIT_LOCKED: 'marks.edit_after_lock',
  PUBLISH: 'marks.publish',
  GRADING: 'grading.manage',
  RESULTS_VIEW: 'results.view',
  COMPUTE: 'results.compute',
  SIGN_CLASS: 'report_cards.sign_class',
  SIGN_PRINCIPAL: 'report_cards.sign_principal',
  ANALYTICS: 'analytics.view',
  TESTS_MANAGE: 'online_tests.manage',
  TESTS_TAKE: 'online_tests.take',
  FEES_COLLECT: 'fees.collect',
} as const;

export interface MarkInput {
  studentId: string;
  /** null with status 'scored' clears the mark. */
  score: number | null;
  status: MarkStatus;
}

export interface MarkChange {
  studentId: string;
  from: { score: number | null; status: MarkStatus } | null;
  to: { score: number | null; status: MarkStatus } | null;
}

export type SaveMode = 'entry' | 'moderation' | 'after_lock';

const num = (v: string | null) => (v === null ? null : Number(v));

/** The day after `date` (YYYY-MM-DD). */
const nextDay = (date: string) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/**
 * Shared rules for assessments and marks (ADR 0009 §1–2): sheet targets, lock state,
 * the mark-sheet state machine, post-lock auditing and result staleness.
 */
@Injectable()
export class AssessmentService {
  constructor(
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  /** Marks lock at the end of the lock date in the tenant's time zone. */
  locksAt(ctx: RequestContext, lockOn: string | null): Date | null {
    return lockOn ? zonedTimeToUtc(nextDay(lockOn), '00:00', requireTenant(ctx).timezone) : null;
  }

  async assessment(trx: TenantTrx, id: string) {
    const a = await trx
      .selectFrom('app.assessment')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Assessment');
    return a;
  }

  async component(trx: TenantTrx, id: string) {
    const c = await trx
      .selectFrom('app.assessment_component as c')
      .innerJoin('app.subject as s', 's.id', 'c.subject_id')
      .selectAll('c')
      .select(['s.name as subject_name', 's.department_id as subject_department_id'])
      .where('c.id', '=', id)
      .executeTakeFirst();
    if (!c) throw notFound('Component');
    return c;
  }

  /** Class-level target of an assessment: students and parents of the class match it. */
  assessmentTarget(tree: GroupTree, groupId: string): Target {
    return tree.target(groupId);
  }

  /** A mark sheet's target: the section chain, the subject and its department. */
  sheetTarget(
    tree: GroupTree,
    groupId: string,
    subjectId: string,
    subjectDepartmentId: string | null,
  ): Target {
    const t = tree.target(groupId);
    return {
      ...t,
      subjectId,
      departmentIds: [
        ...new Set([
          ...(t.departmentIds ?? []),
          ...(subjectDepartmentId ? [subjectDepartmentId] : []),
        ]),
      ],
      studentId: NO_STUDENT,
    };
  }

  /** Groups under the assessment's group that hold active students (one sheet each). */
  async sheetGroups(trx: TenantTrx, tree: GroupTree, groupId: string): Promise<string[]> {
    const ids = tree.descendants(groupId);
    const rows = await trx
      .selectFrom('app.student')
      .select('group_id')
      .distinct()
      .where('group_id', 'in', ids)
      .where('status', '=', 'active')
      .execute();
    const has = new Set(rows.map((r) => r.group_id));
    return ids.filter((id) => has.has(id));
  }

  isLocked(a: { locks_at: Date | null }, status: SheetStatusValue, now = new Date()) {
    return status === 'approved' || (!!a.locks_at && now >= a.locks_at);
  }

  /** What the caller may do on a sheet. */
  abilities(ctx: RequestContext, target: Target, status: SheetStatusValue, locked: boolean) {
    const can = (p: string) => this.authz.can(ctx, p, target);
    const enter = can(P.ENTER);
    const moderate = can(P.MODERATE);
    const approve = can(P.APPROVE);
    const editAfterLock = can(P.EDIT_LOCKED);
    return {
      view: enter || moderate || approve || editAfterLock || can(P.MANAGE),
      enter: !locked && status === 'draft' && enter,
      moderate: !locked && (status === 'submitted' || status === 'moderated') && moderate,
      editAfterLock: locked && editAfterLock,
      submit: status === 'draft' && enter,
      markModerated: status === 'submitted' && moderate,
      approve: (status === 'moderated' || (status === 'submitted' && moderate)) && approve,
      return:
        (status === 'submitted' && moderate) || (status === 'moderated' && (moderate || approve)),
    };
  }

  /** The sheet row, created on first use, locked for this transaction. */
  async sheet(trx: TenantTrx, tenantId: string, componentId: string, groupId: string) {
    await trx
      .insertInto('app.mark_sheet')
      .values({
        tenant_id: tenantId,
        component_id: componentId,
        group_id: groupId,
        updated_at: new Date(),
      })
      .onConflict((oc) => oc.columns(['tenant_id', 'component_id', 'group_id']).doNothing())
      .execute();
    return trx
      .selectFrom('app.mark_sheet')
      .selectAll()
      .where('component_id', '=', componentId)
      .where('group_id', '=', groupId)
      .forUpdate()
      .executeTakeFirstOrThrow();
  }

  /** Active students enrolled directly in the sheet's group. */
  roster(trx: TenantTrx, groupId: string) {
    return trx
      .selectFrom('app.student')
      .select(['id', 'full_name', 'roll_no', 'admission_no'])
      .where('group_id', '=', groupId)
      .where('status', '=', 'active')
      .orderBy(sql`nullif(regexp_replace(roll_no, '\\D', '', 'g'), '')::int nulls last`)
      .orderBy('full_name')
      .execute();
  }

  /** Loads component, assessment and sheet for (componentId, groupId) and checks the group. */
  async loadSheet(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    componentId: string,
    groupId: string,
  ) {
    const component = await this.component(trx, componentId);
    const assessment = await this.assessment(trx, component.assessment_id);
    if (!tree.descendants(assessment.group_id).includes(groupId))
      throw badRequest('group_not_in_assessment', 'That group is not part of this assessment');
    const target = this.sheetTarget(
      tree,
      groupId,
      component.subject_id,
      component.subject_department_id,
    );
    const sheet = await this.sheet(trx, requireTenant(ctx).tenantId, componentId, groupId);
    const locked = this.isLocked(assessment, sheet.status);
    const can = this.abilities(ctx, target, sheet.status, locked);
    if (!can.view) throw forbidden();
    return { component, assessment, sheet, target, locked, can };
  }

  /**
   * Saves marks under the state machine (ADR 0009 §2): the teacher while the sheet is a
   * draft; the HOD while it is submitted (audited as moderation); after lock only with
   * marks.edit_after_lock and a reason (audited with old and new values).
   */
  async saveMarks(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    input: { componentId: string; groupId: string; marks: MarkInput[]; reason?: string | null },
  ) {
    const tenantId = requireTenant(ctx).tenantId;
    const userId = requireSession(ctx).userId;
    const s = await this.loadSheet(ctx, trx, tree, input.componentId, input.groupId);
    let mode: SaveMode;
    if (s.can.editAfterLock) mode = 'after_lock';
    else if (s.can.moderate) mode = 'moderation';
    else if (s.can.enter) mode = 'entry';
    else if (s.locked) throw new AppError(409, 'locked', 'Marks are locked for this sheet');
    else if (s.sheet.status !== 'draft')
      throw new AppError(
        409,
        'sheet_submitted',
        'This sheet has been submitted and waits for review',
      );
    else throw forbidden();
    const reason = input.reason?.trim() || null;
    if (mode === 'after_lock' && !reason)
      throw badRequest('reason_required', 'Say why the marks are changing after lock');

    const max = Number(s.component.max_marks);
    const roster = new Set((await this.roster(trx, input.groupId)).map((r) => r.id));
    const seen = new Set<string>();
    for (const m of input.marks) {
      if (seen.has(m.studentId)) throw badRequest('duplicate_student', 'A student appears twice');
      seen.add(m.studentId);
      if (!roster.has(m.studentId))
        throw badRequest('student_not_in_group', 'A student is not in this group', {
          studentId: m.studentId,
        });
      if (m.status !== 'scored' && m.score !== null)
        throw badRequest('score_with_status', 'Absent and exempt marks have no score', {
          studentId: m.studentId,
        });
      if (m.status === 'scored' && m.score !== null && !validScore(m.score, max))
        throw badRequest(
          'score_out_of_range',
          `Marks must be between 0 and ${max}, to two decimals`,
          {
            studentId: m.studentId,
            max,
          },
        );
    }

    const existing = new Map(
      (input.marks.length
        ? await trx
            .selectFrom('app.mark')
            .select(['student_id', 'score', 'status'])
            .where('component_id', '=', input.componentId)
            .where(
              'student_id',
              'in',
              input.marks.map((m) => m.studentId),
            )
            .forUpdate()
            .execute()
        : []
      ).map((r) => [r.student_id, { score: num(r.score), status: r.status }]),
    );
    const changes: MarkChange[] = [];
    const now = new Date();
    for (const m of input.marks) {
      const from = existing.get(m.studentId) ?? null;
      const clear = m.status === 'scored' && m.score === null;
      const to = clear ? null : { score: m.score, status: m.status };
      if (from === null && to === null) continue;
      if (from && to && from.status === to.status && from.score === to.score) continue;
      changes.push({ studentId: m.studentId, from, to });
      if (to === null)
        await trx
          .deleteFrom('app.mark')
          .where('component_id', '=', input.componentId)
          .where('student_id', '=', m.studentId)
          .execute();
      else
        await trx
          .insertInto('app.mark')
          .values({
            tenant_id: tenantId,
            component_id: input.componentId,
            student_id: m.studentId,
            score: to.score,
            status: to.status,
            entered_by_user_id: userId,
            updated_at: now,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'component_id', 'student_id']).doUpdateSet({
              score: to.score,
              status: to.status,
              entered_by_user_id: userId,
              updated_at: now,
            }),
          )
          .execute();
    }
    if (changes.length) {
      await this.markStale(trx, [s.assessment.id]);
      if (mode !== 'entry')
        await this.audit.record(
          trx,
          ctx,
          mode === 'after_lock' ? 'marks.changed_after_lock' : 'marks.moderated',
          { type: 'mark_sheet', id: s.sheet.id },
          {
            componentId: input.componentId,
            groupId: input.groupId,
            assessmentId: s.assessment.id,
            subjectId: s.component.subject_id,
            reason,
            changes,
          },
        );
      await trx
        .updateTable('app.mark_sheet')
        .set({ updated_at: now })
        .where('id', '=', s.sheet.id)
        .execute();
    }
    return { mode, changed: changes.length, sheetId: s.sheet.id };
  }

  /** Any mark change makes results built on it stale (ADR 0009 §2). */
  async markStale(trx: TenantTrx, assessmentIds: string[]) {
    if (!assessmentIds.length) return;
    await trx
      .updateTable('app.result_set')
      .set({ stale: true, updated_at: new Date() })
      .where((eb) => eb.or([eb('revision', '>', 0), eb('status', '=', 'computing')]))
      .where(
        'id',
        'in',
        trx
          .selectFrom('app.result_set_assessment')
          .select('result_set_id')
          .where('assessment_id', 'in', assessmentIds),
      )
      .execute();
  }

  /** The caller's name for a sign-off: their staff record, else their account. */
  async signerName(ctx: RequestContext, trx: TenantTrx): Promise<string> {
    const staff = await trx
      .selectFrom('app.staff')
      .select('full_name')
      .where('membership_id', '=', requireMember(ctx).membershipId)
      .executeTakeFirst();
    if (staff) return staff.full_name;
    const user = await trx
      .selectFrom('identity.user_account')
      .select('display_name')
      .where('id', '=', requireSession(ctx).userId)
      .executeTakeFirst();
    return user?.display_name ?? 'Signed';
  }

  /** The current academic year (or the given one), 404 if none. */
  async year(trx: TenantTrx, yearId?: string) {
    let q = trx.selectFrom('app.academic_year').selectAll();
    q = yearId ? q.where('id', '=', yearId) : q.where('is_current', '=', true);
    const y = await q.executeTakeFirst();
    if (!y)
      throw yearId
        ? notFound('Academic year')
        : conflict('no_current_year', 'Set up the current academic year first');
    return y;
  }
}
