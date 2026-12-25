import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { isoWeekday, localDate, zonedTimeToUtc } from '@edusaas/domain';
import {
  type BoardEvent,
  DEFAULT_LIVE_RULES,
  deleteAtFor,
  eventBytes,
  liveMark,
  normalisePoints,
} from '@edusaas/media';
import type { Target } from '@edusaas/permissions';
import { AttendanceService, NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { storageUsedBytes } from '../billing/plan-limits';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { displayName } from '../comms/comms-common';
import { TenantPools } from '../tenancy/tenant-pools.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { myStaffId, TimetableService } from '../timetable/timetable.service';
import { LIVE_GATEWAY, type LiveEvent, type LiveGateway } from './live-gateway';

export const HOST = 'live_classes.host';
export const JOIN = 'live_classes.join';
export const MANAGE = 'live_classes.manage';
export const WATCH = 'recordings.view';
export const RETENTION_FEATURE = 'extended_video_retention';

/** Tokens last a lesson and a bit; a reconnect fetches a new one. */
const TOKEN_SECONDS = 2 * 3600;
/** A class left running this long after its period ends is closed by the clock. */
export const TIMEOUT_AFTER_END_MS = 2 * 3600_000;

export type LiveRole = 'host' | 'staff' | 'student';

export interface SessionRow {
  id: string;
  tenant_id: string;
  branch_id: string;
  group_id: string;
  slot_id: string | null;
  subject_id: string | null;
  staff_id: string | null;
  on_date: string;
  scheduled_start: Date;
  scheduled_end: Date;
  status: 'live' | 'ended';
  recording: boolean;
  recording_note: 'off' | 'no_feature' | 'storage_full' | null;
  started_at: Date;
  started_by_user_id: string;
  ended_at: Date | null;
  end_reason: string | null;
  attendance_status: string;
  attendance_session_id: string | null;
  delete_at: Date | null;
  warned_at: Date | null;
  tier: 'hot' | 'infrequent';
  media_deleted_at: Date | null;
}

export const SETTINGS_DEFAULTS = {
  autoAttendance: true,
  minPresencePercent: DEFAULT_LIVE_RULES.minPresencePercent,
  lateAfterMinutes: DEFAULT_LIVE_RULES.lateAfterMinutes,
  recordByDefault: true,
  audioKbps: 40,
};
export type LiveSettings = typeof SETTINGS_DEFAULTS;

export const rawKey = (tenantId: string, sessionId: string, trackSid: string) =>
  `media/${tenantId}/${sessionId}/raw/${trackSid}`;
export const mediaPrefix = (tenantId: string, sessionId: string) =>
  `media/${tenantId}/${sessionId}/`;

/** Which recorded track a published LiveKit track is, from its source and name. */
export function trackKindOf(
  source: string,
  name: string,
): {
  kind: 'board' | 'camera' | 'audio';
  source: 'screen' | 'whiteboard' | 'board_camera' | 'camera' | 'microphone';
} | null {
  if (source === 'microphone') return { kind: 'audio', source: 'microphone' };
  if (source === 'screen_share')
    return { kind: 'board', source: name === 'whiteboard' ? 'whiteboard' : 'screen' };
  if (source === 'camera')
    return name === 'board_camera'
      ? { kind: 'board', source: 'board_camera' }
      : { kind: 'camera', source: 'camera' };
  return null;
}

/**
 * Live classes (ADR 0012 §1, §3, §9, §10): sessions on timetable lessons, who may
 * host and join, presence and auto-attendance, the board and chat, quality samples,
 * and the LiveKit webhook. Controllers stay thin.
 */
@Injectable()
export class LiveService {
  private readonly logger = new Logger('Live');

  constructor(
    private readonly db: TenantDb,
    @Inject(TenantPools) private readonly pools: TenantPools,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly timetable: TimetableService,
    private readonly attendance: AttendanceService,
    @Inject(LIVE_GATEWAY) readonly gateway: LiveGateway,
  ) {}

  // ------------------------------------------------------------------ settings

  async settings(trx: TenantTrx): Promise<LiveSettings> {
    const r = await trx.selectFrom('app.live_setting').selectAll().executeTakeFirst();
    if (!r) return { ...SETTINGS_DEFAULTS };
    return {
      autoAttendance: r.auto_attendance,
      minPresencePercent: r.min_presence_percent,
      lateAfterMinutes: r.late_after_minutes,
      recordByDefault: r.record_by_default,
      audioKbps: r.audio_kbps,
    };
  }

  // ------------------------------------------------------------------ access

  targetOf(tree: GroupTree, s: { group_id: string; subject_id: string | null }): Target {
    return { ...tree.target(s.group_id), subjectId: s.subject_id, studentId: NO_STUDENT };
  }

  /** The teacher of the lesson that day (the substitute, if any). */
  private async teacherOf(trx: TenantTrx, s: Pick<SessionRow, 'slot_id' | 'staff_id' | 'on_date'>) {
    if (!s.slot_id) return s.staff_id;
    const slot = await this.timetable.slot(trx, s.slot_id).catch(() => null);
    if (!slot) return s.staff_id;
    return (await this.timetable.teacherOn(trx, slot, s.on_date)).staffId;
  }

  /** live_classes.host over the group and subject, or the lesson's teacher holding it anywhere. */
  async mayHost(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    s: Pick<SessionRow, 'group_id' | 'subject_id' | 'slot_id' | 'staff_id' | 'on_date'>,
  ): Promise<boolean> {
    if (this.authz.can(ctx, HOST, this.targetOf(tree, s))) return true;
    if (!this.authz.holdsAnywhere(ctx, HOST)) return false;
    const me = await myStaffId(trx, ctx);
    return !!me && me === (await this.teacherOf(trx, s));
  }

  /** The student record of the caller in this group, if they are one of its students. */
  private async myStudentIn(ctx: RequestContext, trx: TenantTrx, groupId: string) {
    const ids = requireMember(ctx).subject.studentIds;
    if (!ids.length) return null;
    const r = await trx
      .selectFrom('app.student')
      .select('id')
      .where('id', 'in', [...ids])
      .where('group_id', '=', groupId)
      .where('status', '=', 'active')
      .executeTakeFirst();
    return r?.id ?? null;
  }

  /** How the caller takes part: host, staff observer or student; null if not at all. */
  async roleIn(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    s: SessionRow,
  ): Promise<{ role: LiveRole; studentId: string | null } | null> {
    if (await this.mayHost(ctx, trx, tree, s)) return { role: 'host', studentId: null };
    const target = this.targetOf(tree, s);
    const studentId = await this.myStudentIn(ctx, trx, s.group_id);
    if (studentId && this.authz.can(ctx, JOIN, { ...target, studentId }))
      return { role: 'student', studentId };
    if (this.authz.can(ctx, JOIN, target) || this.authz.can(ctx, MANAGE, { branchId: s.branch_id }))
      return { role: 'staff', studentId: null };
    return null;
  }

  async session(trx: TenantTrx, id: string, lock = false): Promise<SessionRow> {
    let q = trx.selectFrom('app.live_session').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw notFound('Live class');
    return s as SessionRow;
  }

  // ------------------------------------------------------------------ today

  /** Lessons today for the caller (the ones they teach or attend), with any live class. */
  async today(ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    this.authz.checkEntitlement(tenant, JOIN);
    const date = localDate(new Date(), tenant.timezone);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const year = await this.timetable.currentYear(trx).catch(() => null);
      if (!year) return { date, lessons: [] };
      const weekday = isoWeekday(date);
      const me = await myStaffId(trx, ctx);
      const subject = requireMember(ctx).subject;
      const groupIds = subject.studentIds.length
        ? (
            await trx
              .selectFrom('app.student')
              .select('group_id')
              .where('id', 'in', [...subject.studentIds])
              .where('status', '=', 'active')
              .execute()
          ).map((r) => r.group_id)
        : [];
      const slots = [
        ...(me ? await this.timetable.slots(trx, { yearId: year, weekday, staffId: me }) : []),
        ...(groupIds.length
          ? await this.timetable.slots(trx, { yearId: year, weekday, groupIds })
          : []),
      ];
      // Lessons I cover today as a substitute.
      if (me) {
        const subs = await trx
          .selectFrom('app.substitution')
          .select('slot_id')
          .where('on_date', '=', date)
          .where('substitute_staff_id', '=', me)
          .execute();
        if (subs.length)
          slots.push(...(await this.timetable.slots(trx, { ids: subs.map((s) => s.slot_id) })));
      }
      const unique = [...new Map(slots.map((s) => [s.id, s])).values()].sort((a, b) =>
        a.starts_at.localeCompare(b.starts_at),
      );
      const sessions = unique.length
        ? await trx
            .selectFrom('app.live_session')
            .selectAll()
            .where('on_date', '=', date)
            .where(
              'slot_id',
              'in',
              unique.map((s) => s.id),
            )
            .execute()
        : [];
      const bySlot = new Map(sessions.map((s) => [s.slot_id, s as SessionRow]));
      const lessons = [];
      for (const slot of unique) {
        const teacher = await this.timetable.teacherOn(trx, slot, date);
        if (teacher.cancelled) continue;
        const s = bySlot.get(slot.id) ?? null;
        const shape = {
          group_id: slot.group_id,
          subject_id: slot.subject_id,
          slot_id: slot.id,
          staff_id: slot.staff_id,
          on_date: date,
        };
        const canHost = await this.mayHost(ctx, trx, tree, shape);
        lessons.push({
          slotId: slot.id,
          groupName: tree.displayName(slot.group_id),
          subjectName: slot.subject_name,
          periodName: slot.period_name,
          startsAt: slot.starts_at.slice(0, 5),
          endsAt: slot.ends_at.slice(0, 5),
          canHost,
          session: s ? this.view(s, tree) : null,
        });
      }
      return { date, lessons };
    });
  }

  view(s: SessionRow, tree: GroupTree, subjectName?: string | null) {
    return {
      id: s.id,
      slotId: s.slot_id,
      groupId: s.group_id,
      groupName: tree.displayName(s.group_id),
      subjectId: s.subject_id,
      ...(subjectName !== undefined ? { subjectName } : {}),
      date: s.on_date,
      scheduledStart: s.scheduled_start,
      scheduledEnd: s.scheduled_end,
      status: s.status,
      recording: s.recording,
      recordingNote: s.recording_note,
      startedAt: s.started_at,
      endedAt: s.ended_at,
      attendanceStatus: s.attendance_status,
      deleteAt: s.delete_at,
      mediaDeletedAt: s.media_deleted_at,
    };
  }

  // ------------------------------------------------------------------ start, join, end

  /** Starts (or rejoins) the live class for a lesson today. */
  async start(ctx: RequestContext, slotId: string, record: boolean | undefined) {
    const tenant = requireTenant(ctx);
    this.authz.checkEntitlement(tenant, HOST);
    const date = localDate(new Date(), tenant.timezone);
    const userId = requireSession(ctx).userId;
    const out = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const slot = await this.timetable.slot(trx, slotId);
      if (isoWeekday(date) !== slot.weekday)
        throw badRequest('wrong_day', 'This lesson is not on today');
      const teacher = await this.timetable.teacherOn(trx, slot, date);
      if (teacher.cancelled) throw conflict('lesson_cancelled', 'This lesson is cancelled today');
      const shape = {
        group_id: slot.group_id,
        subject_id: slot.subject_id,
        slot_id: slot.id,
        staff_id: slot.staff_id,
        on_date: date,
      };
      if (!(await this.mayHost(ctx, trx, tree, shape))) throw forbidden();

      const existing = await trx
        .selectFrom('app.live_session')
        .selectAll()
        .where('slot_id', '=', slot.id)
        .where('on_date', '=', date)
        .forUpdate()
        .executeTakeFirst();
      if (existing?.status === 'live') return { s: existing as SessionRow, created: false };

      const settings = await this.settings(trx);
      const want = record ?? settings.recordByDefault;
      let note: SessionRow['recording_note'] = want ? null : 'off';
      if (want && !this.authz.hasFeature(ctx, 'class_recordings')) note = 'no_feature';
      const gb = tenant.limits?.storage_gb;
      if (want && !note && gb !== null && gb !== undefined) {
        if ((await storageUsedBytes(trx)) >= gb * 1024 ** 3) note = 'storage_full';
      }
      const recording = want && !note;

      let s: SessionRow;
      if (existing) {
        // Ended by mistake: the same lesson reopens, keeping what was recorded.
        s = (await trx
          .updateTable('app.live_session')
          .set({
            status: 'live',
            ended_at: null,
            ended_by_user_id: null,
            end_reason: null,
            recording: existing.recording || recording,
            recording_note: existing.recording || recording ? null : note,
            attendance_status: 'pending',
            delete_at: null,
          })
          .where('id', '=', existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()) as SessionRow;
      } else {
        s = (await trx
          .insertInto('app.live_session')
          .values({
            tenant_id: tenant.tenantId,
            branch_id: slot.branch_id,
            group_id: slot.group_id,
            slot_id: slot.id,
            subject_id: slot.subject_id,
            staff_id: teacher.staffId,
            on_date: date,
            scheduled_start: zonedTimeToUtc(date, slot.starts_at.slice(0, 5), tenant.timezone),
            scheduled_end: zonedTimeToUtc(date, slot.ends_at.slice(0, 5), tenant.timezone),
            recording,
            recording_note: note,
            started_by_user_id: userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow()) as SessionRow;
      }
      await this.audit.record(
        trx,
        ctx,
        existing ? 'live.reopened' : 'live.started',
        { type: 'live_session', id: s.id },
        { slotId: slot.id, date, recording, recordingNote: note },
      );
      const roster = await this.attendance.roster(trx, slot.group_id);
      return { s, created: true, size: roster.length, subject: slot.subject_name, tree };
    });
    if (out.created) await this.gateway.createRoom(out.s.id, (out.size ?? 0) + 20);
    const join = await this.join(ctx, out.s.id);
    return join;
  }

  /** A join token for a running class (ADR 0012 §1, §10: one lookup and a signature). */
  async join(ctx: RequestContext, sessionId: string) {
    const tenant = requireTenant(ctx);
    this.authz.checkEntitlement(tenant, JOIN);
    const member = requireMember(ctx);
    const r = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId);
      const who = await this.roleIn(ctx, trx, tree, s);
      if (!who) throw forbidden();
      if (s.status !== 'live') throw conflict('class_ended', 'This class has ended');
      const subject = s.subject_id
        ? await trx
            .selectFrom('app.subject')
            .select('name')
            .where('id', '=', s.subject_id)
            .executeTakeFirst()
        : null;
      const name = await displayName(trx, requireSession(ctx).userId);
      return { s, who, tree, name, subjectName: subject?.name ?? null };
    });
    const token = await this.gateway.token({
      room: r.s.id,
      identity: member.membershipId,
      name: r.name,
      role: r.who.role,
      ttlSeconds: TOKEN_SECONDS,
    });
    return {
      url: this.gateway.url,
      provider: this.gateway.provider,
      token,
      identity: member.membershipId,
      role: r.who.role,
      session: this.view(r.s, r.tree, r.subjectName),
    };
  }

  /** Ends the class: stops recording, closes the room, then applies attendance. */
  async end(ctx: RequestContext, sessionId: string) {
    const r = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId, true);
      if (!(await this.mayHost(ctx, trx, tree, s))) throw forbidden();
      if (s.status === 'ended') return { egress: [] as string[], already: true };
      const egress = await this.closeIn(trx, s, 'host', requireSession(ctx).userId);
      await this.audit.record(trx, ctx, 'live.ended', { type: 'live_session', id: s.id });
      return { egress, already: false };
    });
    if (!r.already) await this.afterClose(sessionId, r.egress);
    const attendance = await this.applyAttendance(ctx, sessionId).catch((e: Error) => {
      this.logger.warn(`Auto-attendance failed for ${sessionId}: ${e.message}`);
      return 'failed' as const;
    });
    return { status: 'ended', attendance };
  }

  /** Marks the session ended inside a transaction; returns the egress ids to stop. */
  async closeIn(
    trx: TenantTrx,
    s: SessionRow,
    reason: 'host' | 'room_finished' | 'timeout',
    userId: string | null,
    now = new Date(),
  ): Promise<string[]> {
    const tenant = await trx
      .selectFrom('app.tenant')
      .select('features')
      .where('tenant_id', '=', s.tenant_id)
      .executeTakeFirst();
    const extended = !!(tenant?.features as string[] | null)?.includes(RETENTION_FEATURE);
    await trx
      .updateTable('app.live_session')
      .set({
        status: 'ended',
        ended_at: now,
        ended_by_user_id: userId,
        end_reason: reason,
        delete_at: s.recording ? deleteAtFor(now, extended, null) : null,
      })
      .where('id', '=', s.id)
      .execute();
    await trx
      .updateTable('app.live_presence')
      .set({ left_at: now })
      .where('session_id', '=', s.id)
      .where('left_at', 'is', null)
      .execute();
    const recording = await trx
      .selectFrom('app.media_track')
      .select('egress_id')
      .where('session_id', '=', s.id)
      .where('status', '=', 'recording')
      .execute();
    return recording.map((t) => t.egress_id).filter((e): e is string => !!e);
  }

  async afterClose(sessionId: string, egress: string[]) {
    for (const e of egress) await this.gateway.stopEgress(e).catch(() => undefined);
    await this.gateway
      .closeRoom(sessionId)
      .catch((e: Error) => this.logger.warn(`Closing room ${sessionId} failed: ${e.message}`));
  }

  // ------------------------------------------------------------------ attendance

  /**
   * Auto-attendance (ADR 0012 §9): students without a mark get present, late or absent
   * from their time in the room; marks already made by hand are kept.
   */
  async applyAttendance(ctx: RequestContext, sessionId: string) {
    const prep = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId);
      if (!(await this.mayHost(ctx, trx, tree, s))) throw forbidden();
      if (s.status !== 'ended') throw conflict('class_running', 'End the class first');
      const settings = await this.settings(trx);
      const done = async (
        status: 'off' | 'skipped_locked' | 'applied',
        regId: string | null = null,
      ) => {
        await trx
          .updateTable('app.live_session')
          .set({ attendance_status: status, attendance_session_id: regId })
          .where('id', '=', s.id)
          .execute();
        return { status } as const;
      };
      if (
        !settings.autoAttendance ||
        !s.slot_id ||
        !this.authz.hasFeature(ctx, 'period_attendance')
      )
        return done('off');
      const reg = await this.attendance.resolve(ctx, trx, tree, {
        kind: 'period',
        slotId: s.slot_id,
        date: s.on_date,
      });
      if ((await this.attendance.lockTime(ctx, trx, reg)).getTime() <= Date.now())
        return done('skipped_locked');
      const existing = await this.attendance.findSession(trx, reg);
      const marked = existing ? await this.attendance.records(trx, existing.id) : new Map();
      const roster = await this.attendance.roster(trx, s.group_id);
      const presence = await trx
        .selectFrom('app.live_presence')
        .select(['student_id', 'joined_at', 'left_at'])
        .where('session_id', '=', s.id)
        .where('student_id', 'is not', null)
        .execute();
      const minutes = Math.round(
        (s.scheduled_end.getTime() - s.scheduled_start.getTime()) / 60_000,
      );
      const records = roster
        .filter((st) => !marked.has(st.id))
        .map((st) => ({
          studentId: st.id,
          status: liveMark(
            presence
              .filter((p) => p.student_id === st.id)
              .map((p) => ({ from: p.joined_at, to: p.left_at })),
            s.started_at,
            s.ended_at!,
            minutes,
            {
              minPresencePercent: settings.minPresencePercent,
              lateAfterMinutes: settings.lateAfterMinutes,
            },
          ).status,
        }));
      return { s, records, version: existing?.version ?? null, regId: existing?.id ?? null };
    });
    if ('status' in prep) return prep.status;
    let regId = prep.regId;
    if (prep.records.length) {
      const saved = await this.attendance.save(ctx, {
        kind: 'period',
        slotId: prep.s.slot_id!,
        date: prep.s.on_date,
        records: prep.records,
        baseVersion: prep.version,
        source: 'live',
      });
      regId = saved.sessionId;
    }
    await this.db.run(ctx, (trx) =>
      trx
        .updateTable('app.live_session')
        .set({ attendance_status: 'applied', attendance_session_id: regId })
        .where('id', '=', prep.s.id)
        .execute(),
    );
    return 'applied' as const;
  }

  // ------------------------------------------------------------------ presence

  /** Opens or closes the caller's stay in the room (client reports; webhooks do the same). */
  async presence(ctx: RequestContext, sessionId: string, event: 'joined' | 'left') {
    const member = requireMember(ctx);
    await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId);
      const who = await this.roleIn(ctx, trx, tree, s);
      if (!who) throw forbidden();
      if (event === 'joined' && s.status !== 'live')
        throw conflict('class_ended', 'This class has ended');
      await this.mark(trx, s, member.membershipId, event, new Date(), who);
    });
  }

  private async mark(
    trx: TenantTrx,
    s: SessionRow,
    membershipId: string,
    event: 'joined' | 'left',
    at: Date,
    who?: { role: LiveRole; studentId: string | null },
  ) {
    if (event === 'left') {
      await trx
        .updateTable('app.live_presence')
        .set({ left_at: at })
        .where('session_id', '=', s.id)
        .where('membership_id', '=', membershipId)
        .where('left_at', 'is', null)
        .execute();
      return;
    }
    if (s.status !== 'live') return;
    let role = who;
    if (!role) {
      const st = await trx
        .selectFrom('app.student')
        .select('id')
        .where('membership_id', '=', membershipId)
        .where('group_id', '=', s.group_id)
        .executeTakeFirst();
      role = st ? { role: 'student', studentId: st.id } : { role: 'staff', studentId: null };
    }
    await trx
      .insertInto('app.live_presence')
      .values({
        tenant_id: s.tenant_id,
        session_id: s.id,
        membership_id: membershipId,
        student_id: role.studentId,
        role: role.role,
        joined_at: at,
      })
      .onConflict((oc) =>
        oc
          .columns(['tenant_id', 'session_id', 'membership_id'])
          .where('left_at', 'is', null)
          .doNothing(),
      )
      .execute();
  }

  // ------------------------------------------------------------------ webhook

  /** A verified LiveKit event. Unknown rooms are ignored (another environment's, or deleted). */
  async onEvent(ev: LiveEvent) {
    if (!ev.room || !/^[0-9a-f-]{36}$/i.test(ev.room)) return { handled: false };
    // The room may belong to a tenant in any database (ADR 0015 section 2).
    const [tenantId] = await this.pools.tenantsWithWork(async (db) => {
      const t = await sql<{
        t: string | null;
      }>`select app.live_session_tenant(${ev.room}::uuid) t`.execute(db);
      return t.rows[0]?.t ? [t.rows[0].t] : [];
    });
    if (!tenantId) return { handled: false };
    switch (ev.type) {
      case 'participant_joined':
      case 'participant_left':
        await this.db.runAsSystem(tenantId, async (trx) => {
          const s = await this.session(trx, ev.room);
          const member = await trx
            .selectFrom('app.membership')
            .select('id')
            .where('id', '=', /^[0-9a-f-]{36}$/i.test(ev.identity) ? ev.identity : NO_STUDENT)
            .executeTakeFirst();
          if (member)
            await this.mark(
              trx,
              s,
              member.id,
              ev.type === 'participant_joined' ? 'joined' : 'left',
              ev.at,
            );
        });
        return { handled: true };
      case 'track_published':
        return { handled: await this.onTrack(tenantId, ev) };
      case 'egress_ended':
        await this.db.runAsSystem(tenantId, async (trx) => {
          const track = await trx
            .selectFrom('app.media_track as m')
            .innerJoin('app.live_session as s', 's.id', 'm.session_id')
            .select(['m.id', 'm.raw_key', 's.started_at'])
            .where('m.egress_id', '=', ev.egressId)
            .executeTakeFirst();
          if (!track) return;
          await trx
            .updateTable('app.media_track')
            .set({
              status: ev.ok ? 'raw_ready' : 'failed',
              raw_key: ev.filename ?? track.raw_key,
              raw_bytes: ev.sizeBytes,
              raw_duration_ms: ev.durationMs,
              error: ev.error?.slice(0, 1000) ?? null,
              ...(ev.startedAt
                ? {
                    started_at: ev.startedAt,
                    offset_ms: Math.max(0, ev.startedAt.getTime() - track.started_at.getTime()),
                  }
                : {}),
              ended_at: ev.endedAt ?? new Date(),
              updated_at: new Date(),
            })
            .where('id', '=', track.id)
            .where('status', '=', 'recording')
            .execute();
        });
        return { handled: true };
      case 'room_finished': {
        const egress = await this.db.runAsSystem(tenantId, async (trx) => {
          const s = await this.session(trx, ev.room, true);
          if (s.status !== 'live') return null;
          return this.closeIn(trx, s, 'room_finished', null);
        });
        if (egress) await this.afterClose(ev.room, egress);
        return { handled: true };
      }
      default:
        return { handled: false };
    }
  }

  /** Starts one Track Egress for a host track of a recorded class (ADR 0012 §4). */
  private async onTrack(
    tenantId: string,
    ev: Extract<LiveEvent, { type: 'track_published' }>,
  ): Promise<boolean> {
    const kind = trackKindOf(ev.source, ev.name);
    if (!kind) return false;
    const plan = await this.db.runAsSystem(tenantId, async (trx) => {
      const s = await this.session(trx, ev.room);
      if (s.status !== 'live' || !s.recording) return null;
      // Only hosts' tracks are recorded: never a student's microphone.
      const student = await trx
        .selectFrom('app.student')
        .select('id')
        .where(
          'membership_id',
          '=',
          /^[0-9a-f-]{36}$/i.test(ev.identity) ? ev.identity : NO_STUDENT,
        )
        .executeTakeFirst();
      const presence = await trx
        .selectFrom('app.live_presence')
        .select('role')
        .where('session_id', '=', s.id)
        .where(
          'membership_id',
          '=',
          /^[0-9a-f-]{36}$/i.test(ev.identity) ? ev.identity : NO_STUDENT,
        )
        .orderBy('joined_at', 'desc')
        .executeTakeFirst();
      if (student || presence?.role === 'student') return null;
      const dup = await trx
        .selectFrom('app.media_track')
        .select('id')
        .where('session_id', '=', s.id)
        .where('track_sid', '=', ev.trackSid)
        .executeTakeFirst();
      if (dup) return null;
      return s;
    });
    if (!plan) return false;
    const key = rawKey(tenantId, plan.id, ev.trackSid);
    const { egressId } = await this.gateway.startTrackEgress(plan.id, ev.trackSid, key);
    try {
      await this.db.runAsSystem(tenantId, (trx) =>
        trx
          .insertInto('app.media_track')
          .values({
            tenant_id: tenantId,
            session_id: plan.id,
            kind: kind.kind,
            source: kind.source,
            track_sid: ev.trackSid,
            egress_id: egressId,
            raw_key: key,
            offset_ms: Math.max(0, Date.now() - plan.started_at.getTime()),
          })
          .execute(),
      );
    } catch (e) {
      await this.gateway.stopEgress(egressId);
      throw e;
    }
    return true;
  }

  // ------------------------------------------------------------------ board and chat

  /** Host board events, in batches; a retried batch writes nothing twice. */
  async addBoard(ctx: RequestContext, sessionId: string, events: BoardEvent[]) {
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId);
      if (!(await this.mayHost(ctx, trx, tree, s))) throw forbidden();
      if (s.status !== 'live') throw conflict('class_ended', 'This class has ended');
      const rows = events.map((e) => {
        const clean = e.kind === 'stroke' ? { ...e, points: normalisePoints(e.points) } : e;
        return {
          tenant_id: s.tenant_id,
          session_id: s.id,
          seq: clean.seq,
          t_ms: clean.t,
          kind: clean.kind,
          data: JSON.stringify(clean),
          bytes: eventBytes(clean),
        };
      });
      const saved = await trx
        .insertInto('app.board_event')
        .values(rows)
        .onConflict((oc) => oc.columns(['tenant_id', 'session_id', 'seq']).doNothing())
        .returning('seq')
        .execute();
      return { saved: saved.length, received: rows.length };
    });
  }

  /** Board events after a sequence number: late joiners, and playback. */
  async board(ctx: RequestContext, sessionId: string, after: number) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.viewable(ctx, trx, sessionId);
      const rows = await trx
        .selectFrom('app.board_event')
        .select('data')
        .where('session_id', '=', s.id)
        .where('seq', '>', after)
        .orderBy('seq')
        .limit(5000)
        .execute();
      return {
        events: rows.map((r) => r.data as unknown as BoardEvent),
        more: rows.length === 5000,
      };
    });
  }

  /** Participants, or anyone who may watch the recording. */
  async viewable(ctx: RequestContext, trx: TenantTrx, sessionId: string) {
    const tree = await this.people.tree(ctx, trx);
    const s = await this.session(trx, sessionId);
    if (await this.roleIn(ctx, trx, tree, s)) return s;
    const target = this.targetOf(tree, s);
    const studentId = await this.myStudentIn(ctx, trx, s.group_id);
    const kids = requireMember(ctx).subject.childStudentIds;
    const child = kids.length
      ? await trx
          .selectFrom('app.student')
          .select('id')
          .where('id', 'in', [...kids])
          .where('group_id', '=', s.group_id)
          .executeTakeFirst()
      : null;
    const as = studentId ?? child?.id ?? NO_STUDENT;
    if (this.authz.can(ctx, WATCH, { ...target, studentId: as })) return s;
    throw forbidden();
  }

  async postChat(ctx: RequestContext, sessionId: string, body: string) {
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await this.session(trx, sessionId);
      if (!(await this.roleIn(ctx, trx, tree, s))) throw forbidden();
      if (s.status !== 'live') throw conflict('class_ended', 'This class has ended');
      const name = await displayName(trx, requireSession(ctx).userId);
      const row = await trx
        .insertInto('app.live_chat')
        .values({
          tenant_id: s.tenant_id,
          session_id: s.id,
          membership_id: requireMember(ctx).membershipId,
          author_name: name,
          body,
          t_ms: Math.max(0, Date.now() - s.started_at.getTime()),
        })
        .returning(['id', 't_ms', 'sent_at'])
        .executeTakeFirstOrThrow();
      return { id: row.id, author: name, body, t: row.t_ms, sentAt: row.sent_at };
    });
  }

  async chat(ctx: RequestContext, sessionId: string) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.viewable(ctx, trx, sessionId);
      const rows = await trx
        .selectFrom('app.live_chat')
        .select(['id', 'author_name', 'body', 't_ms', 'sent_at', 'membership_id'])
        .where('session_id', '=', s.id)
        .where('hidden', '=', false)
        .orderBy('sent_at')
        .limit(2000)
        .execute();
      return {
        messages: rows.map((m) => ({
          id: m.id,
          author: m.author_name,
          body: m.body,
          t: m.t_ms,
          sentAt: m.sent_at,
          mine: m.membership_id === requireMember(ctx).membershipId,
        })),
      };
    });
  }
}
