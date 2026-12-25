import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { ATTENDANCE_STATUSES, isoWeekday, summarise } from '@edusaas/domain';
import type { AttendanceStatus } from '@edusaas/db';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, forbidden, notFound } from '../common/errors';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, todayIn } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { myStaffId, TimetableService } from '../timetable/timetable.service';
import {
  AttendanceService,
  EDIT_AFTER_LOCK,
  MARK,
  NO_STUDENT,
  VIEW,
  type Register,
} from './attendance.service';
import { verifyScanCode } from './scan-code';

const status = z.enum(ATTENDANCE_STATUSES);

const registerKey = z
  .object({
    kind: z.enum(['daily', 'period']),
    groupId: uuid.optional(),
    slotId: uuid.optional(),
    date: isoDate,
  })
  .refine((k) => (k.kind === 'daily' ? !!k.groupId : !!k.slotId), {
    message: 'A daily register needs groupId, a period register slotId',
    path: ['kind'],
  });

const saveInput = z
  .object({
    kind: z.enum(['daily', 'period']),
    groupId: uuid.optional(),
    slotId: uuid.optional(),
    date: isoDate,
    opId: uuid.optional(),
    baseVersion: z.number().int().min(0).nullish(),
    offline: z.boolean().optional(),
    reason: optText(500),
    records: z
      .array(z.object({ studentId: uuid, status, note: optText(300).optional() }))
      .min(1)
      .max(1000),
  })
  .refine((k) => (k.kind === 'daily' ? !!k.groupId : !!k.slotId), {
    message: 'A daily register needs groupId, a period register slotId',
    path: ['kind'],
  });

const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/**
 * Daily and period registers (ADR 0008 §3–7): today's list, the roster with its
 * marks, saving (online and from the offline outbox), ID-card scanning and reports.
 */
@Controller('v1')
export class AttendanceController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly timetable: TimetableService,
    private readonly attendance: AttendanceService,
  ) {}

  /** The registers the caller can mark on a date: daily groups and their lessons. */
  @Get('attendance/today')
  @RequirePermission(MARK)
  async today(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const date = parse(z.object({ date: isoDate.optional() }), q).date ?? todayIn(tenant.timezone);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const staffId = await myStaffId(trx, ctx);
      const markable = tree.groups.filter(
        (g) => !g.archived_at && this.authz.can(ctx, MARK, tree.target(g.id)),
      );
      const counts = markable.length
        ? await trx
            .selectFrom('app.student')
            .select(['group_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where(
              'group_id',
              'in',
              markable.map((g) => g.id),
            )
            .where('status', '=', 'active')
            .groupBy('group_id')
            .execute()
        : [];
      const size = new Map(counts.map((c) => [c.group_id, Number(c.n)]));
      const daily = markable.filter((g) => size.get(g.id)).slice(0, 200);

      let lessons: {
        slot: Awaited<ReturnType<TimetableService['slots']>>[number];
        covering: boolean;
      }[] = [];
      if (staffId && this.authz.hasFeature(ctx, 'period_attendance')) {
        const yearId = await this.timetable.currentYear(trx).catch(() => null);
        if (yearId) {
          const own = await this.timetable.slots(trx, {
            yearId,
            staffId,
            weekday: isoWeekday(date),
          });
          const subs = await trx
            .selectFrom('app.substitution')
            .select(['slot_id', 'substitute_staff_id'])
            .where('on_date', '=', date)
            .execute();
          const away = new Set(
            subs.filter((s) => s.substitute_staff_id !== staffId).map((s) => s.slot_id),
          );
          const covering = subs
            .filter((s) => s.substitute_staff_id === staffId)
            .map((s) => s.slot_id);
          const cover = covering.length ? await this.timetable.slots(trx, { ids: covering }) : [];
          lessons = [
            ...own.filter((s) => !away.has(s.id)).map((slot) => ({ slot, covering: false })),
            ...cover.map((slot) => ({ slot, covering: true })),
          ].sort((a, b) => a.slot.starts_at.localeCompare(b.slot.starts_at));
        }
      }

      const groupIds = [
        ...new Set([...daily.map((g) => g.id), ...lessons.map((l) => l.slot.group_id)]),
      ];
      const sessions = groupIds.length
        ? await trx
            .selectFrom('app.attendance_session as s')
            .leftJoin('app.attendance_record as r', 'r.session_id', 's.id')
            .select([
              's.id',
              's.kind',
              's.group_id',
              's.period_id',
              's.version',
              's.locks_at',
              (eb) => eb.fn.count<string>('r.student_id').as('marked'),
            ])
            .where('s.on_date', '=', date)
            .where('s.group_id', 'in', groupIds)
            .groupBy('s.id')
            .execute()
        : [];
      const now = Date.now();
      const sessionView = (s: (typeof sessions)[number] | undefined) =>
        s
          ? {
              id: s.id,
              version: s.version,
              marked: Number(s.marked),
              locked: now >= s.locks_at.getTime(),
            }
          : null;
      const working = new Map<string, boolean>();
      for (const b of new Set([
        ...daily.map((g) => g.branch_id),
        ...lessons.map((l) => l.slot.branch_id),
      ]))
        working.set(b, await this.timetable.isWorkingDay(trx, b, date));
      return {
        date,
        staffId,
        daily: daily.map((g) => ({
          groupId: g.id,
          groupName: tree.displayName(g.id),
          branchId: g.branch_id,
          students: size.get(g.id) ?? 0,
          working: working.get(g.branch_id) ?? false,
          session: sessionView(sessions.find((s) => s.kind === 'daily' && s.group_id === g.id)),
        })),
        periods: lessons.map(({ slot, covering }) => ({
          slot: this.timetable.view(slot, tree),
          covering,
          working: working.get(slot.branch_id) ?? false,
          session: sessionView(
            sessions.find(
              (s) =>
                s.kind === 'period' &&
                s.group_id === slot.group_id &&
                s.period_id === slot.period_id,
            ),
          ),
        })),
      };
    });
  }

  /** A register's roster with today's marks, version and lock state (also cached offline). */
  @Get('attendance/register')
  async register(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const key = parse(registerKey, q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const reg = await this.attendance.resolve(ctx, trx, tree, key);
      const staffId = await myStaffId(trx, ctx);
      if (!this.attendance.mayView(ctx, reg, staffId)) throw forbidden();
      return this.registerView(ctx, trx, tree, reg, staffId);
    });
  }

  private async registerView(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: Awaited<ReturnType<PeopleService['tree']>>,
    reg: Register,
    staffId: string | null,
  ) {
    const session = await this.attendance.findSession(trx, reg);
    const locksAt = session?.locks_at ?? (await this.attendance.lockTime(ctx, trx, reg));
    const records = session ? await this.attendance.records(trx, session.id) : new Map();
    const roster = await this.attendance.roster(trx, reg.groupId);
    const extra = [...records.keys()].filter((id) => !roster.some((s) => s.id === id));
    const former = extra.length
      ? await trx
          .selectFrom('app.student')
          .select(['id', 'full_name', 'roll_no', 'admission_no'])
          .where('id', 'in', extra)
          .execute()
      : [];
    const working = await this.timetable.isWorkingDay(trx, reg.branchId, reg.date);
    const today = todayIn(requireTenant(ctx).timezone);
    return {
      kind: reg.kind,
      date: reg.date,
      groupId: reg.groupId,
      groupName: tree.displayName(reg.groupId),
      branchId: reg.branchId,
      slot: reg.slot ? this.timetable.view(reg.slot, tree) : null,
      teacherStaffId: reg.teacherStaffId,
      session: session
        ? { id: session.id, version: session.version, recordingStatus: session.recording_status }
        : null,
      version: session?.version ?? 0,
      locksAt: locksAt.toISOString(),
      locked: Date.now() >= locksAt.getTime(),
      working,
      future: reg.date > today,
      canMark: this.attendance.mayMark(ctx, reg, staffId),
      canEditAfterLock: this.authz.can(ctx, EDIT_AFTER_LOCK, reg.target),
      students: [...roster, ...former].map((s) => {
        const r = records.get(s.id);
        return {
          id: s.id,
          name: s.full_name,
          rollNo: s.roll_no,
          admissionNo: s.admission_no,
          inGroup: roster.includes(s),
          status: (r?.status ?? null) as AttendanceStatus | null,
          note: r?.note ?? null,
          source: r?.source ?? null,
        };
      }),
    };
  }

  /**
   * Saves marks. The PWA's offline outbox sends the same body with `opId`,
   * `baseVersion` and `offline: true`; replays return the first result.
   */
  @Put('attendance/sessions')
  @RequirePermission(MARK)
  async save(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(saveInput, body);
    return this.attendance.save(ctx, {
      kind: b.kind,
      groupId: b.groupId,
      slotId: b.slotId,
      date: b.date,
      opId: b.opId,
      baseVersion: b.baseVersion ?? null,
      reason: b.reason,
      source: b.offline ? 'offline' : 'manual',
      records: b.records,
    });
  }

  /** Marks the student on a scanned ID card (or typed admission number) present. */
  @Post('attendance/scan')
  @RequirePermission(MARK)
  async scan(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          kind: z.enum(['daily', 'period']),
          groupId: uuid.optional(),
          slotId: uuid.optional(),
          date: isoDate,
          code: z.string().trim().min(1).max(200),
          opId: uuid.optional(),
        })
        .refine((k) => (k.kind === 'daily' ? !!k.groupId : !!k.slotId), {
          message: 'A daily register needs groupId, a period register slotId',
          path: ['kind'],
        }),
      body,
    );
    const student = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const reg = await this.attendance.resolve(ctx, trx, tree, b);
      const tenant = await trx
        .selectFrom('app.tenant')
        .select('scan_secret')
        .where('tenant_id', '=', requireTenant(ctx).tenantId)
        .executeTakeFirstOrThrow();
      const fromCode = verifyScanCode(tenant.scan_secret, b.code);
      if (!fromCode && b.code.startsWith('EDS1.'))
        throw badRequest('invalid_code', 'This card is not from this organisation');
      const s = await trx
        .selectFrom('app.student')
        .select(['id', 'full_name', 'group_id', 'status'])
        .where((eb) =>
          fromCode
            ? eb('id', '=', fromCode)
            : eb(eb.fn('lower', ['admission_no']), '=', b.code.toLowerCase()),
        )
        .executeTakeFirst();
      if (!s) throw notFound('Student');
      if (s.group_id !== reg.groupId || s.status !== 'active')
        throw badRequest('not_in_register', `${s.full_name} is not in this register`);
      return s;
    });
    const result = await this.attendance.save(ctx, {
      kind: b.kind,
      groupId: b.groupId,
      slotId: b.slotId,
      date: b.date,
      opId: b.opId,
      source: 'scan',
      records: [{ studentId: student.id, status: 'present' }],
    });
    return { student: { id: student.id, name: student.full_name }, status: 'present', result };
  }

  /** Flags that a recording will be attached later ("recording pending"), or clears the flag. */
  @Patch('attendance/sessions/:sessionId')
  async patchSession(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, sessionId);
    const b = parse(z.object({ recordingPending: z.boolean() }), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const { session, reg } = await this.attendance.sessionById(ctx, trx, tree, id, 'view');
      if (session.kind !== 'period')
        throw badRequest('not_a_period', 'Recordings belong to period registers');
      this.authz.requireFeature(ctx, 'class_recordings');
      if (
        !this.authz.can(ctx, 'recordings.upload', reg.target) &&
        !this.attendance.mayMark(ctx, reg, await myStaffId(trx, ctx))
      )
        throw forbidden();
      if (session.recording_status === 'ready')
        throw badRequest('recording_attached', 'A recording is already attached');
      await trx
        .updateTable('app.attendance_session')
        .set({ recording_status: b.recordingPending ? 'pending' : 'none' })
        .where('id', '=', id)
        .execute();
      return { id, recordingStatus: b.recordingPending ? 'pending' : 'none' };
    });
  }

  /** A month of daily registers for a group, with each student's totals. */
  @Get('attendance/month')
  @RequirePermission(VIEW)
  async month(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        groupId: uuid,
        month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM'),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      if (!tree.get(f.groupId)) throw notFound('Group');
      this.authz.authorize(ctx, VIEW, { ...tree.target(f.groupId), studentId: NO_STUDENT });
      const from = `${f.month}-01`;
      const to = addDays(addDays(from, 31).slice(0, 8) + '01', -1);
      const sessions = await trx
        .selectFrom('app.attendance_session')
        .select(['id', 'on_date'])
        .where('kind', '=', 'daily')
        .where('group_id', '=', f.groupId)
        .where('on_date', '>=', from)
        .where('on_date', '<=', to)
        .orderBy('on_date')
        .execute();
      const records = sessions.length
        ? await trx
            .selectFrom('app.attendance_record')
            .select(['session_id', 'student_id', 'status'])
            .where(
              'session_id',
              'in',
              sessions.map((s) => s.id),
            )
            .execute()
        : [];
      const roster = await this.attendance.roster(trx, f.groupId);
      const dateOf = new Map(sessions.map((s) => [s.id, s.on_date]));
      const extra = [...new Set(records.map((r) => r.student_id))].filter(
        (id) => !roster.some((s) => s.id === id),
      );
      const former = extra.length
        ? await trx
            .selectFrom('app.student')
            .select(['id', 'full_name', 'roll_no', 'admission_no'])
            .where('id', 'in', extra)
            .execute()
        : [];
      return {
        groupId: f.groupId,
        groupName: tree.displayName(f.groupId),
        month: f.month,
        dates: sessions.map((s) => s.on_date),
        students: [...roster, ...former].map((s) => {
          const mine = records.filter((r) => r.student_id === s.id);
          return {
            id: s.id,
            name: s.full_name,
            rollNo: s.roll_no,
            marks: Object.fromEntries(mine.map((r) => [dateOf.get(r.session_id)!, r.status])),
            summary: summarise(mine.map((r) => r.status)),
          };
        }),
      };
    });
  }

  /** A student's attendance over a range (default: the last 90 days). */
  @Get('students/:studentId/attendance')
  @RequirePermission(VIEW)
  async student(
    @Param('studentId') studentId: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const f = parse(z.object({ from: isoDate.optional(), to: isoDate.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, VIEW);
      return this.studentReport(ctx, trx, id, f.from, f.to, true);
    });
  }

  /** Parents and students: each linked child's (or my own) last 30 days. */
  @Get('attendance/mine')
  @RequirePermission(VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = requireMember(ctx).subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])];
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const out = [];
      for (const id of ids) {
        try {
          const { student } = await this.people.student(ctx, trx, id, VIEW, tree);
          out.push({
            student: { id, name: student.full_name, groupName: tree.displayName(student.group_id) },
            ...(await this.studentReport(ctx, trx, id, undefined, undefined, false, 30)),
          });
        } catch {
          // Out of scope or removed: leave it out.
        }
      }
      return { children: out };
    });
  }

  private async studentReport(
    ctx: RequestContext,
    trx: TenantTrx,
    studentId: string,
    from: string | undefined,
    to: string | undefined,
    withNotes: boolean,
    days = 90,
  ) {
    const today = todayIn(requireTenant(ctx).timezone);
    const end = to ?? today;
    const start = from ?? addDays(end, -(days - 1));
    if (end < start) throw badRequest('invalid_dates', '"to" is before "from"');
    if (Date.parse(end) - Date.parse(start) > 400 * 86_400_000)
      throw badRequest('invalid_dates', 'Ask for at most 400 days at a time');
    const rows = await trx
      .selectFrom('app.attendance_record as r')
      .innerJoin('app.attendance_session as s', 's.id', 'r.session_id')
      .leftJoin('app.subject as sub', 'sub.id', 's.subject_id')
      .select([
        's.kind',
        's.on_date',
        's.starts_at',
        'r.status',
        'r.note',
        'sub.name as subject_name',
      ])
      .where('r.student_id', '=', studentId)
      .where('s.on_date', '>=', start)
      .where('s.on_date', '<=', end)
      .orderBy('s.on_date', 'desc')
      .orderBy('s.starts_at')
      .execute();
    const daily = rows.filter((r) => r.kind === 'daily');
    const period = rows.filter((r) => r.kind === 'period');
    const subjects = [...new Set(period.map((p) => p.subject_name ?? '—'))];
    return {
      from: start,
      to: end,
      summary: summarise(daily.map((r) => r.status)),
      days: daily.map((r) => ({
        date: r.on_date,
        status: r.status,
        ...(withNotes ? { note: r.note } : {}),
      })),
      bySubject: subjects.map((name) => ({
        subjectName: name,
        summary: summarise(
          period.filter((p) => (p.subject_name ?? '—') === name).map((p) => p.status),
        ),
      })),
    };
  }
}
