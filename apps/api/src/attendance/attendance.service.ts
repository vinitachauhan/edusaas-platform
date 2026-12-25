import { Injectable } from '@nestjs/common';
import {
  isoWeekday,
  locksAt,
  mergeRecords,
  type IncomingRecord,
  type RecordConflict,
  type ServerRecord,
} from '@edusaas/domain';
import type { AttendanceSource, AttendanceStatus } from '@edusaas/db';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { todayIn } from '../common/tenant-data';
import {
  NotificationsService,
  type AttendanceChangeForAlert,
} from '../notifications/notifications.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { myStaffId, TimetableService, type SlotRow } from '../timetable/timetable.service';

export const VIEW = 'attendance.view';
export const MARK = 'attendance.mark';
export const EDIT_AFTER_LOCK = 'attendance.edit_after_lock';

export interface RegisterKey {
  kind: 'daily' | 'period';
  groupId?: string;
  slotId?: string;
  date: string;
}

export interface Register {
  kind: 'daily' | 'period';
  date: string;
  groupId: string;
  branchId: string;
  slot: SlotRow | null;
  /** Who teaches the period that day (the substitute, if any). */
  teacherStaffId: string | null;
  target: Target;
}

export interface SaveInput extends RegisterKey {
  /** Device operation id (offline outbox): a replay returns the first result. */
  opId?: string;
  /** The session version the device last saw; null for a register it created. */
  baseVersion?: number | null;
  records: IncomingRecord[];
  /** Why, when the register is locked. */
  reason?: string | null;
  source?: AttendanceSource;
}

export interface SaveResult {
  status: 'saved' | 'change_requested' | 'unchanged';
  sessionId: string;
  version: number;
  applied: number;
  unchanged: number;
  conflicts: RecordConflict[];
  locked: boolean;
  changeId?: string;
  replayed?: boolean;
}

interface SessionRow {
  id: string;
  version: number;
  locks_at: Date;
  kind: 'daily' | 'period';
  on_date: string;
}

const DEFAULTS = {
  daily_lock_time: '18:00',
  period_lock_minutes: 120,
  alert_statuses: ['absent'] as AttendanceStatus[],
  alert_period_absence: false,
  alert_channels: ['in_app', 'sms'] as ('in_app' | 'sms' | 'email')[],
};

/**
 * A student id no one has. Register targets carry it so `self` and `linked_children`
 * grants (which match a child's own group) never open a whole class register; a
 * parent sees their child's attendance through the student routes instead.
 */
export const NO_STUDENT = '00000000-0000-0000-0000-000000000000';

const OFFLINE_REASON = 'Marked offline before the lock time';

/**
 * Registers: who may open and mark them, saving with offline merge rules, the lock
 * and changes after it (ADR 0008 §3–6). Controllers stay thin; scan and approval go
 * through the same save path.
 */
@Injectable()
export class AttendanceService {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly timetable: TimetableService,
    private readonly notifications: NotificationsService,
  ) {}

  async settings(trx: TenantTrx) {
    const row = await trx.selectFrom('app.attendance_setting').selectAll().executeTakeFirst();
    return {
      dailyLockTime: (row?.daily_lock_time ?? DEFAULTS.daily_lock_time).slice(0, 5),
      periodLockMinutes: row?.period_lock_minutes ?? DEFAULTS.period_lock_minutes,
      alertStatuses: row?.alert_statuses ?? DEFAULTS.alert_statuses,
      alertPeriodAbsence: row?.alert_period_absence ?? DEFAULTS.alert_period_absence,
      alertChannels: row?.alert_channels ?? DEFAULTS.alert_channels,
    };
  }

  /** The register a key names. Period registers need the plan feature and a lesson that day. */
  async resolve(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    key: RegisterKey,
  ): Promise<Register> {
    this.authz.checkEntitlement(requireTenant(ctx), VIEW);
    if (key.kind === 'period') {
      this.authz.requireFeature(ctx, 'period_attendance');
      if (!key.slotId) throw badRequest('slot_required', 'Choose the lesson');
      const slot = await this.timetable.slot(trx, key.slotId);
      if (isoWeekday(key.date) !== slot.weekday)
        throw badRequest('wrong_day', 'This lesson is not on that day');
      const teacher = await this.timetable.teacherOn(trx, slot, key.date);
      if (teacher.cancelled)
        throw conflict('lesson_cancelled', 'This lesson is cancelled that day');
      return {
        kind: 'period',
        date: key.date,
        groupId: slot.group_id,
        branchId: slot.branch_id,
        slot,
        teacherStaffId: teacher.staffId,
        target: {
          ...tree.target(slot.group_id),
          subjectId: slot.subject_id,
          studentId: NO_STUDENT,
        },
      };
    }
    if (!key.groupId) throw badRequest('group_required', 'Choose the group');
    const g = tree.get(key.groupId);
    if (!g || g.archived_at) throw notFound('Group');
    return {
      kind: 'daily',
      date: key.date,
      groupId: g.id,
      branchId: g.branch_id,
      slot: null,
      teacherStaffId: null,
      target: { ...tree.target(g.id), studentId: NO_STUDENT },
    };
  }

  /**
   * Daily: attendance.mark over the group. Period: attendance.mark over the group and
   * subject, or the teacher (or that day's substitute) holding attendance.mark at all.
   */
  mayMark(ctx: RequestContext, reg: Register, staffId: string | null): boolean {
    if (this.authz.can(ctx, MARK, reg.target)) return true;
    return (
      reg.kind === 'period' &&
      !!staffId &&
      staffId === reg.teacherStaffId &&
      this.authz.holdsAnywhere(ctx, MARK)
    );
  }

  mayView(ctx: RequestContext, reg: Register, staffId: string | null): boolean {
    return this.authz.can(ctx, VIEW, reg.target) || this.mayMark(ctx, reg, staffId);
  }

  async checkDate(ctx: RequestContext, trx: TenantTrx, reg: Register) {
    if (reg.date > todayIn(requireTenant(ctx).timezone))
      throw badRequest('future_date', 'Attendance cannot be marked ahead of the day');
    if (!(await this.timetable.isWorkingDay(trx, reg.branchId, reg.date)))
      throw badRequest('not_a_working_day', 'That date is not a working day');
  }

  async findSession(trx: TenantTrx, reg: Register) {
    let q = trx
      .selectFrom('app.attendance_session')
      .selectAll()
      .where('kind', '=', reg.kind)
      .where('group_id', '=', reg.groupId)
      .where('on_date', '=', reg.date);
    if (reg.slot) q = q.where('period_id', '=', reg.slot.period_id);
    return q.executeTakeFirst();
  }

  async lockTime(ctx: RequestContext, trx: TenantTrx, reg: Register): Promise<Date> {
    const s = await this.settings(trx);
    return locksAt(
      reg.kind,
      reg.date,
      requireTenant(ctx).timezone,
      { dailyLockTime: s.dailyLockTime, periodLockMinutes: s.periodLockMinutes },
      reg.slot?.ends_at.slice(0, 5),
    );
  }

  /** Creates the session if needed and locks its row for this transaction. */
  private async ensureSession(
    ctx: RequestContext,
    trx: TenantTrx,
    reg: Register,
  ): Promise<SessionRow> {
    const userId = requireSession(ctx).userId;
    await trx
      .insertInto('app.attendance_session')
      .values({
        tenant_id: requireTenant(ctx).tenantId,
        branch_id: reg.branchId,
        group_id: reg.groupId,
        on_date: reg.date,
        kind: reg.kind,
        slot_id: reg.slot?.id ?? null,
        period_id: reg.slot?.period_id ?? null,
        subject_id: reg.slot?.subject_id ?? null,
        staff_id: reg.slot ? reg.teacherStaffId : null,
        starts_at: reg.slot?.starts_at ?? null,
        ends_at: reg.slot?.ends_at ?? null,
        locks_at: await this.lockTime(ctx, trx, reg),
        version: 0,
        created_by_user_id: userId,
        updated_by_user_id: userId,
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
    let q = trx
      .selectFrom('app.attendance_session')
      .select(['id', 'version', 'locks_at', 'kind', 'on_date'])
      .where('kind', '=', reg.kind)
      .where('group_id', '=', reg.groupId)
      .where('on_date', '=', reg.date);
    if (reg.slot) q = q.where('period_id', '=', reg.slot.period_id);
    return q.forUpdate().executeTakeFirstOrThrow();
  }

  /** Active students of the group, by roll number. */
  async roster(trx: TenantTrx, groupId: string) {
    return trx
      .selectFrom('app.student')
      .select(['id', 'full_name', 'roll_no', 'admission_no'])
      .where('group_id', '=', groupId)
      .where('status', '=', 'active')
      .orderBy(({ fn, ref }) => fn.coalesce(ref('roll_no'), ref('full_name')))
      .orderBy('full_name')
      .execute();
  }

  async records(trx: TenantTrx, sessionId: string) {
    const rows = await trx
      .selectFrom('app.attendance_record')
      .select(['student_id', 'status', 'note', 'source', 'changed_in_version', 'updated_at'])
      .where('session_id', '=', sessionId)
      .execute();
    return new Map(rows.map((r) => [r.student_id, r]));
  }

  /**
   * Saves a register (ADR 0008 §4–6). Replays of an `opId` return the first result.
   * Records changed on the server after the device's base version are kept and
   * reported as conflicts. After the lock, an approver's save applies at once (as an
   * approved change, audited with old and new values); anyone else's becomes a
   * change request.
   */
  async save(ctx: RequestContext, input: SaveInput): Promise<SaveResult> {
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    try {
      const out = await this.db.run(ctx, async (trx) => {
        if (input.opId) {
          const prior = await trx
            .selectFrom('app.attendance_sync_op')
            .select(['user_id', 'result'])
            .where('op_id', '=', input.opId)
            .executeTakeFirst();
          if (prior) return { result: this.replayed(prior, userId), alerts: 0 };
          // Claimed first, so a parallel replay waits here and then finds the result.
          await trx
            .insertInto('app.attendance_sync_op')
            .values({
              tenant_id: tenant.tenantId,
              op_id: input.opId,
              user_id: userId,
              result: '{}',
            })
            .execute();
        }
        const r = await this.saveIn(ctx, trx, input);
        if (input.opId)
          await trx
            .updateTable('app.attendance_sync_op')
            .set({ session_id: r.result.sessionId, result: JSON.stringify(r.result) })
            .where('op_id', '=', input.opId)
            .execute();
        return r;
      });
      if (out.alerts) this.notifications.kick(tenant.tenantId);
      return out.result;
    } catch (e) {
      if (input.opId && (e as { code?: string }).code === '23505') {
        const prior = await this.db.run(ctx, (trx) =>
          trx
            .selectFrom('app.attendance_sync_op')
            .select(['user_id', 'result'])
            .where('op_id', '=', input.opId!)
            .executeTakeFirst(),
        );
        if (prior) return this.replayed(prior, userId);
      }
      throw e;
    }
  }

  private replayed(prior: { user_id: string; result: Record<string, unknown> }, userId: string) {
    if (prior.user_id !== userId)
      throw conflict('operation_conflict', 'This operation id belongs to someone else');
    return { ...(prior.result as unknown as SaveResult), replayed: true };
  }

  private async saveIn(
    ctx: RequestContext,
    trx: TenantTrx,
    input: SaveInput,
  ): Promise<{ result: SaveResult; alerts: number }> {
    const tree = await this.people.tree(ctx, trx);
    const reg = await this.resolve(ctx, trx, tree, input);
    const staffId = await myStaffId(trx, ctx);
    if (!this.mayMark(ctx, reg, staffId)) throw forbidden();
    await this.checkDate(ctx, trx, reg);

    const ids = input.records.map((r) => r.studentId);
    if (new Set(ids).size !== ids.length)
      throw badRequest('duplicate_student', 'A student appears twice');
    const session = await this.ensureSession(ctx, trx, reg);
    const server = await this.records(trx, session.id);
    const roster = new Set((await this.roster(trx, reg.groupId)).map((s) => s.id));
    const outside = ids.filter((id) => !roster.has(id) && !server.has(id));
    if (outside.length)
      throw new AppError(400, 'not_in_register', 'Some students are not in this register', {
        studentIds: outside,
      });

    const serverView = new Map<string, ServerRecord>(
      [...server].map(([id, r]) => [
        id,
        { status: r.status, changedInVersion: r.changed_in_version },
      ]),
    );
    // A scan, or a punch at an attendance terminal, marks the student present whatever
    // the register said.
    const merged =
      input.source === 'scan' || input.source === 'device'
        ? {
            apply: input.records.filter((r) => server.get(r.studentId)?.status !== r.status),
            conflicts: [],
            unchanged: input.records.filter((r) => server.get(r.studentId)?.status === r.status)
              .length,
          }
        : mergeRecords(serverView, input.records, input.baseVersion ?? null);
    // A note left out keeps the note already there.
    const apply = merged.apply
      .map((r) => ({
        ...r,
        note: r.note === undefined ? (server.get(r.studentId)?.note ?? null) : r.note,
      }))
      .filter((r) => {
        const s = server.get(r.studentId);
        return !s || s.status !== r.status || (s.note ?? null) !== r.note;
      });
    const unchanged = merged.unchanged + (merged.apply.length - apply.length);
    const locked = Date.now() >= session.locks_at.getTime();
    const base = {
      sessionId: session.id,
      unchanged,
      conflicts: merged.conflicts,
      locked,
    };
    if (!apply.length)
      return {
        result: { ...base, status: 'unchanged', version: session.version, applied: 0 },
        alerts: 0,
      };

    if (locked) {
      const reason = input.reason?.trim() || (input.source === 'offline' ? OFFLINE_REASON : null);
      if (!reason)
        throw badRequest('reason_required', 'Give a reason for changing a locked register');
      const items = apply.map((r) => ({ studentId: r.studentId, status: r.status, note: r.note }));
      if (!this.authz.can(ctx, EDIT_AFTER_LOCK, reg.target)) {
        const change = await trx
          .insertInto('app.attendance_change')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            session_id: session.id,
            requested_by_user_id: requireSession(ctx).userId,
            reason: reason.slice(0, 500),
            changes: JSON.stringify(items),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.audit.record(
          trx,
          ctx,
          'attendance.change_requested',
          { type: 'attendance_session', id: session.id },
          { changeId: change.id, count: items.length },
        );
        return {
          result: {
            ...base,
            status: 'change_requested',
            version: session.version,
            applied: 0,
            changeId: change.id,
          },
          alerts: 0,
        };
      }
      // An approver's own edit applies now and is kept as an approved request.
      const change = await trx
        .insertInto('app.attendance_change')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          session_id: session.id,
          requested_by_user_id: requireSession(ctx).userId,
          reason: reason.slice(0, 500),
          changes: JSON.stringify(items),
          status: 'approved',
          decided_by_user_id: requireSession(ctx).userId,
          decided_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const applied = await this.apply(ctx, trx, reg, session, server, apply, 'approved_change');
      await this.auditLockedChange(trx, ctx, session.id, change.id, reason, server, apply);
      return {
        result: {
          ...base,
          status: 'saved',
          version: applied.version,
          applied: apply.length,
          changeId: change.id,
        },
        alerts: applied.alerts,
      };
    }

    const applied = await this.apply(
      ctx,
      trx,
      reg,
      session,
      server,
      apply,
      input.source ?? 'manual',
    );
    await this.audit.record(
      trx,
      ctx,
      'attendance.marked',
      { type: 'attendance_session', id: session.id },
      { kind: reg.kind, date: reg.date, applied: apply.length, conflicts: merged.conflicts.length },
    );
    return {
      result: { ...base, status: 'saved', version: applied.version, applied: apply.length },
      alerts: applied.alerts,
    };
  }

  /** Writes records in one statement, bumps the version and queues alerts. */
  async apply(
    ctx: RequestContext,
    trx: TenantTrx,
    reg: Register,
    session: SessionRow,
    server: Map<string, { status: AttendanceStatus; note: string | null }>,
    records: { studentId: string; status: AttendanceStatus; note: string | null }[],
    source: AttendanceSource,
  ): Promise<{ version: number; alerts: number }> {
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    const version = session.version + 1;
    await trx
      .insertInto('app.attendance_record')
      .values(
        records.map((r) => ({
          tenant_id: tenant.tenantId,
          session_id: session.id,
          student_id: r.studentId,
          status: r.status,
          note: r.note,
          source,
          changed_in_version: version,
          marked_by_user_id: userId,
        })),
      )
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'session_id', 'student_id']).doUpdateSet((eb) => ({
          status: eb.ref('excluded.status'),
          note: eb.ref('excluded.note'),
          source: eb.ref('excluded.source'),
          changed_in_version: eb.ref('excluded.changed_in_version'),
          marked_by_user_id: eb.ref('excluded.marked_by_user_id'),
          updated_at: new Date(),
        })),
      )
      .execute();
    await trx
      .updateTable('app.attendance_session')
      .set({ version, updated_by_user_id: userId, updated_at: new Date() })
      .where('id', '=', session.id)
      .execute();
    session.version = version;
    const changes: AttendanceChangeForAlert[] = records.map((r) => ({
      studentId: r.studentId,
      from: server.get(r.studentId)?.status ?? null,
      to: r.status,
    }));
    const alerts = await this.notifications.queueAttendance(
      trx,
      { tenantId: tenant.tenantId, name: tenant.name },
      {
        id: session.id,
        kind: reg.kind,
        onDate: reg.date,
        periodName: reg.slot?.period_name ?? null,
        subjectName: reg.slot?.subject_name ?? null,
      },
      changes,
    );
    return { version, alerts };
  }

  async auditLockedChange(
    trx: TenantTrx,
    ctx: RequestContext,
    sessionId: string,
    changeId: string,
    reason: string,
    server: Map<string, { status: AttendanceStatus; note: string | null }>,
    records: { studentId: string; status: AttendanceStatus; note: string | null }[],
  ) {
    await this.audit.record(
      trx,
      ctx,
      'attendance.changed_after_lock',
      { type: 'attendance_session', id: sessionId },
      {
        changeId,
        reason,
        changes: records.map((r) => ({
          studentId: r.studentId,
          old: server.get(r.studentId)?.status ?? null,
          new: r.status,
        })),
      },
    );
  }

  /** Loads a session by id with its register, checking `mode` access. */
  async sessionById(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    sessionId: string,
    mode: 'view' | 'mark',
  ) {
    const s = await trx
      .selectFrom('app.attendance_session')
      .selectAll()
      .where('id', '=', sessionId)
      .executeTakeFirst();
    if (!s) throw notFound('Register');
    const slot = s.slot_id ? await this.timetable.slot(trx, s.slot_id).catch(() => null) : null;
    const target: Target = {
      ...tree.target(s.group_id),
      subjectId: s.subject_id,
      studentId: NO_STUDENT,
    };
    const reg: Register = {
      kind: s.kind,
      date: s.on_date,
      groupId: s.group_id,
      branchId: s.branch_id,
      slot,
      teacherStaffId: s.staff_id,
      target,
    };
    const staffId = await myStaffId(trx, ctx);
    const ok = mode === 'view' ? this.mayView(ctx, reg, staffId) : this.mayMark(ctx, reg, staffId);
    if (!ok) throw forbidden();
    return { session: s, reg };
  }
}
