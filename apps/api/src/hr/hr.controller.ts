import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { addDays } from '@edusaas/domain';
import {
  fenceCheck,
  lateMinutes,
  minutesOf,
  monthPeriod,
  periodFromMonth,
  statusAfterCheckOut,
} from '@edusaas/payroll';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { HR, HrService, n, rule, type StaffRow } from './hr.service';

const fix = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
    accuracyM: z.number().min(0).max(100_000),
  })
  .nullable()
  .optional();

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const shiftBody = z
  .object({
    branchId: uuid,
    name: text(80),
    startsAt: time,
    endsAt: time,
    graceMinutes: z.number().int().min(0).max(240).default(10),
    fullDayMinutes: z.number().int().min(30).max(1440).nullable().optional(),
  })
  .refine((s) => minutesOf(s.endsAt) > minutesOf(s.startsAt), {
    message: 'The shift must end after it starts',
    path: ['endsAt'],
  });

const MANUAL = ['present', 'late', 'half_day', 'absent'] as const;
const CONTRACT_WARNING_DAYS = 60;

type AttendanceRow = {
  staff_id: string;
  on_date: string;
  status: string;
  source: string;
  check_in_at: Date | null;
  check_out_at: Date | null;
  late_minutes: number;
  worked_minutes: number | null;
  outside_geofence: boolean;
  distance_m: number | null;
  note: string | null;
  leave_request_id: string | null;
};

const dayView = (r: AttendanceRow) => ({
  date: r.on_date,
  status: r.status,
  source: r.source,
  checkInAt: r.check_in_at?.toISOString() ?? null,
  checkOutAt: r.check_out_at?.toISOString() ?? null,
  lateMinutes: r.late_minutes,
  workedMinutes: r.worked_minutes,
  outsideGeofence: r.outside_geofence,
  distanceM: r.distance_m,
  note: r.note,
});

/**
 * Staff attendance, shifts, geofences, HR settings and appraisals (ADR 0013 §1, §6, §7).
 * Check-in times are the server's, never the device's.
 */
@Controller('v1/hr')
export class HrController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly hr: HrService,
  ) {}

  // ---------------------------------------------------------------- self service

  /** The caller's day, month, balances, requests and shared appraisals. */
  @Get('me')
  @RequirePermission(HR.VIEW)
  async me(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ month: z.string().optional() }), q);
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const me = await this.hr.me(ctx, trx);
      this.authz.authorize(ctx, HR.VIEW, this.hr.target(me));
      const now = this.hr.localNow(ctx);
      const period = f.month ? periodFromMonth(f.month) : `${now.date.slice(0, 7)}-01`;
      if (!period) throw badRequest('bad_month', 'Use YYYY-MM');
      const settings = await this.hr.settings(trx, tenant);
      const shift = await this.shiftOf(trx, me);
      const fence = await trx
        .selectFrom('app.branch_geofence')
        .select(['mode', 'radius_m'])
        .where('branch_id', '=', me.branch_id)
        .executeTakeFirst();
      const today = await this.dayRow(trx, me.id, now.date);
      const month = await this.monthRows(trx, me.id, period);
      const balances = await this.balances(trx, tenant.tenantId, me, now.date, settings);
      const requests = await trx
        .selectFrom('app.leave_request as r')
        .innerJoin('app.leave_type as t', 't.id', 'r.leave_type_id')
        .select([
          'r.id',
          'r.starts_on',
          'r.ends_on',
          'r.half_day',
          'r.days',
          'r.status',
          'r.reason',
          'r.decision_note',
          't.name as type',
        ])
        .where('r.staff_id', '=', me.id)
        .orderBy('r.starts_on', 'desc')
        .limit(30)
        .execute();
      const appraisals = await trx
        .selectFrom('app.appraisal')
        .selectAll()
        .where('staff_id', '=', me.id)
        .where('status', '<>', 'draft')
        .orderBy('created_at', 'desc')
        .execute();
      return {
        staff: { id: me.id, name: me.full_name, designation: me.designation },
        today: {
          date: now.date,
          record: today ? dayView(today) : null,
          canCheckIn:
            this.authz.can(ctx, HR.MARK, this.hr.target(me)) &&
            (!today || today.source === 'device'),
          canCheckOut: !!today?.check_in_at && !today.check_out_at && today.source === 'app',
        },
        shift: shift && {
          name: shift.name,
          startsAt: shift.starts_at.slice(0, 5),
          endsAt: shift.ends_at.slice(0, 5),
          graceMinutes: shift.grace_minutes,
        },
        geofence:
          fence && fence.mode !== 'off' ? { mode: fence.mode, radiusM: fence.radius_m } : null,
        month: { period: period.slice(0, 7), days: month.map(dayView), summary: summarise(month) },
        balances,
        leaveYearStart: this.hr.yearStart(now.date, settings),
        requests: requests.map((r) => ({
          id: r.id,
          type: r.type,
          startsOn: r.starts_on,
          endsOn: r.ends_on,
          halfDay: r.half_day,
          days: n(r.days),
          status: r.status,
          reason: r.reason,
          decisionNote: r.decision_note,
        })),
        appraisals: appraisals.map(appraisalView),
      };
    });
  }

  @Post('check-in')
  @RequirePermission(HR.MARK)
  @HttpCode(200)
  async checkIn(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ location: fix }), body ?? {});
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const me = await this.hr.me(ctx, trx);
      this.authz.authorize(ctx, HR.MARK, this.hr.target(me));
      if (me.status !== 'active') throw forbidden();
      const now = this.hr.localNow(ctx);
      const existing = await this.dayRow(trx, me.id, now.date, true);
      if (existing && existing.source !== 'device')
        throw conflict(
          existing.source === 'leave' ? 'on_leave' : 'already_marked',
          existing.source === 'leave'
            ? 'You are on approved leave today'
            : 'Attendance for today is already recorded',
        );
      const place = await this.place(trx, me.branch_id, b.location ?? null);
      const shift = await this.shiftOf(trx, me);
      const late = lateMinutes(rule(shift), now.minute);
      const row = await trx
        .insertInto('app.staff_attendance')
        .values({
          tenant_id: tenant.tenantId,
          staff_id: me.id,
          branch_id: me.branch_id,
          on_date: now.date,
          status: late > 0 ? 'late' : 'present',
          source: 'app',
          check_in_at: new Date(),
          late_minutes: late,
          ...place,
          marked_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'staff_id', 'on_date']).doUpdateSet({
            status: late > 0 ? 'late' : 'present',
            source: 'app',
            check_in_at: new Date(),
            late_minutes: late,
            ...place,
            marked_by_user_id: requireSession(ctx).userId,
            updated_at: new Date(),
          }),
        )
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'hr.checked_in',
        { type: 'staff', id: me.id },
        { date: now.date, lateMinutes: late, outsideGeofence: place.outside_geofence },
      );
      return dayView(row);
    });
  }

  @Post('check-out')
  @RequirePermission(HR.MARK)
  @HttpCode(200)
  async checkOut(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ location: fix }), body ?? {});
    return this.db.run(ctx, async (trx) => {
      const me = await this.hr.me(ctx, trx);
      this.authz.authorize(ctx, HR.MARK, this.hr.target(me));
      const now = this.hr.localNow(ctx);
      const row = await this.dayRow(trx, me.id, now.date, true);
      if (!row?.check_in_at || row.source !== 'app')
        throw conflict('not_checked_in', 'Check in first');
      if (row.check_out_at) throw conflict('already_checked_out', 'You have already checked out');
      const at = new Date();
      const worked = Math.max(0, Math.round((at.getTime() - row.check_in_at.getTime()) / 60_000));
      const shift = await this.shiftOf(trx, me);
      const status =
        row.status === 'present' || row.status === 'late'
          ? statusAfterCheckOut(rule(shift), row.status, worked)
          : row.status;
      const place = await this.place(trx, me.branch_id, b.location ?? null);
      const updated = await trx
        .updateTable('app.staff_attendance')
        .set({
          check_out_at: at,
          worked_minutes: worked,
          status: status as AttendanceRow['status'] & ('present' | 'late' | 'half_day'),
          // Outside at either end stays flagged.
          outside_geofence: row.outside_geofence || place.outside_geofence,
          updated_at: at,
        })
        .where('staff_id', '=', me.id)
        .where('on_date', '=', now.date)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'hr.checked_out',
        { type: 'staff', id: me.id },
        { date: now.date, workedMinutes: worked, status },
      );
      return dayView(updated);
    });
  }

  // ---------------------------------------------------------------- register

  /** One day's staff register for the caller's scope. */
  @Get('attendance')
  @RequirePermission(HR.VIEW)
  async register(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ date: isoDate.optional(), branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const date = f.date ?? this.hr.localNow(ctx).date;
      let query = this.hr.staffQuery(trx).where('st.status', '=', 'active');
      if (f.branchId) query = query.where('st.branch_id', '=', f.branchId);
      const staff = ((await query.orderBy('st.full_name').execute()) as StaffRow[]).filter((s) =>
        this.authz.can(ctx, HR.VIEW, this.hr.target(s)),
      );
      const rows = staff.length
        ? await trx
            .selectFrom('app.staff_attendance')
            .selectAll()
            .where('on_date', '=', date)
            .where(
              'staff_id',
              'in',
              staff.map((s) => s.id),
            )
            .execute()
        : [];
      const byStaff = new Map(rows.map((r) => [r.staff_id, r]));
      const me = requireSession(ctx).userId;
      return {
        date,
        staff: staff.map((s) => {
          const r = byStaff.get(s.id);
          return {
            staffId: s.id,
            name: s.full_name,
            employeeNo: s.employee_no,
            designation: s.designation,
            branchId: s.branch_id,
            record: r ? dayView(r) : null,
            // Nobody marks their own day by hand; approved leave is changed by cancelling it.
            canMark:
              s.user_id !== me &&
              r?.source !== 'leave' &&
              this.authz.can(ctx, HR.MARK, this.hr.target(s)),
          };
        }),
        summary: summarise(rows),
      };
    });
  }

  /** Manual marks: they replace app and device records and are audited (ADR 0013 §1). */
  @Put('attendance')
  @RequirePermission(HR.MARK)
  async mark(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        date: isoDate,
        entries: z
          .array(z.object({ staffId: uuid, status: z.enum(MANUAL), note: optText(300) }))
          .min(1)
          .max(1000),
      }),
      body,
    );
    const tenant = requireTenant(ctx);
    const me = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const today = this.hr.localNow(ctx).date;
      if (b.date > today) throw badRequest('future_date', 'Attendance cannot be marked ahead');
      const ids = [...new Set(b.entries.map((e) => e.staffId))];
      const staff = new Map(
        ((await this.hr.staffQuery(trx).where('st.id', 'in', ids).execute()) as StaffRow[]).map(
          (s) => [s.id, s],
        ),
      );
      const existing = new Map(
        (
          await trx
            .selectFrom('app.staff_attendance')
            .select(['staff_id', 'source'])
            .where('on_date', '=', b.date)
            .where('staff_id', 'in', ids)
            .forUpdate()
            .execute()
        ).map((r) => [r.staff_id, r.source]),
      );
      const skipped: { staffId: string; reason: string }[] = [];
      let saved = 0;
      for (const e of b.entries) {
        const s = staff.get(e.staffId);
        if (!s) throw notFound('Staff member');
        this.authz.authorize(ctx, HR.MARK, this.hr.target(s));
        if (s.user_id === me)
          throw new AppError(403, 'self_manual', 'Someone else must mark your attendance by hand');
        if (existing.get(s.id) === 'leave') {
          skipped.push({ staffId: s.id, reason: 'on_leave' });
          continue;
        }
        const values = {
          status: e.status,
          source: 'manual' as const,
          note: e.note || null,
          late_minutes: 0,
          marked_by_user_id: me,
          updated_at: new Date(),
        };
        await trx
          .insertInto('app.staff_attendance')
          .values({
            tenant_id: tenant.tenantId,
            staff_id: s.id,
            branch_id: s.branch_id,
            on_date: b.date,
            ...values,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'staff_id', 'on_date']).doUpdateSet(values))
          .execute();
        saved++;
      }
      await this.audit.record(
        trx,
        ctx,
        'hr.attendance_marked',
        { type: 'staff_attendance', id: b.date },
        { date: b.date, count: saved, entries: b.entries.map((e) => [e.staffId, e.status]) },
      );
      return { saved, skipped };
    });
  }

  /** A staff member's month. */
  @Get('staff/:staffId/attendance')
  @RequirePermission(HR.VIEW)
  async month(
    @Param('staffId') staffId: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const f = parse(z.object({ month: z.string().optional() }), q);
    return this.db.run(ctx, async (trx) => {
      await this.hr.staff(ctx, trx, id, HR.VIEW);
      const month = f.month ?? this.hr.localNow(ctx).date.slice(0, 7);
      const period = periodFromMonth(month);
      if (!period) throw badRequest('bad_month', 'Use YYYY-MM');
      const rows = await this.monthRows(trx, id, period);
      return { period: month, days: rows.map(dayView), summary: summarise(rows) };
    });
  }

  /** The HR picture of one staff member for managers: shift, balances, appraisals, documents. */
  @Get('staff/:staffId')
  @RequirePermission(HR.VIEW)
  async staffOverview(@Param('staffId') staffId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, staffId);
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, HR.VIEW);
      const target = this.hr.target(s);
      const manage = this.authz.can(ctx, HR.MANAGE, target);
      const now = this.hr.localNow(ctx);
      const settings = await this.hr.settings(trx, tenant);
      const shifts = manage
        ? await trx
            .selectFrom('app.shift')
            .select(['id', 'name', 'starts_at', 'ends_at'])
            .where('branch_id', '=', s.branch_id)
            .where('archived_at', 'is', null)
            .orderBy('starts_at')
            .execute()
        : [];
      const shift = await this.shiftOf(trx, s);
      const appraisals =
        manage || s.user_id === requireSession(ctx).userId
          ? await trx
              .selectFrom('app.appraisal')
              .selectAll()
              .where('staff_id', '=', s.id)
              .where((eb) => (manage ? eb.lit(true) : eb('status', '<>', 'draft')))
              .orderBy('created_at', 'desc')
              .execute()
          : [];
      return {
        staff: {
          id: s.id,
          name: s.full_name,
          employeeNo: s.employee_no,
          designation: s.designation,
          branchId: s.branch_id,
          joinedOn: s.joined_on,
          status: s.status,
        },
        shift: shift && { id: shift.id, name: shift.name },
        shifts: shifts.map((x) => ({
          id: x.id,
          name: x.name,
          startsAt: x.starts_at.slice(0, 5),
          endsAt: x.ends_at.slice(0, 5),
        })),
        balances: await this.balances(trx, tenant.tenantId, s, now.date, settings),
        appraisals: appraisals.map(appraisalView),
        can: {
          manage,
          adjust: manage,
          appraise: manage,
        },
      };
    });
  }

  // ---------------------------------------------------------------- settings

  @Get('settings')
  @RequirePermission(HR.MANAGE)
  async settings(@Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const branches = (
        await trx
          .selectFrom('app.branch')
          .select(['id', 'name'])
          .where('archived_at', 'is', null)
          .orderBy('name')
          .execute()
      ).filter((b) => this.authz.can(ctx, HR.MANAGE, { branchId: b.id }));
      const ids = branches.map((b) => b.id);
      const shifts = ids.length
        ? await trx
            .selectFrom('app.shift')
            .selectAll()
            .where('branch_id', 'in', ids)
            .where('archived_at', 'is', null)
            .orderBy('name')
            .execute()
        : [];
      const fences = ids.length
        ? await trx
            .selectFrom('app.branch_geofence')
            .selectAll()
            .where('branch_id', 'in', ids)
            .execute()
        : [];
      const types = await trx.selectFrom('app.leave_type').selectAll().orderBy('code').execute();
      return {
        settings: await this.hr.settings(trx, tenant),
        tenantWide: this.authz.can(ctx, HR.MANAGE, { branchId: null }),
        branches: branches.map((b) => {
          const g = fences.find((x) => x.branch_id === b.id);
          return {
            id: b.id,
            name: b.name,
            geofence: g
              ? { latitude: g.latitude, longitude: g.longitude, radiusM: g.radius_m, mode: g.mode }
              : null,
          };
        }),
        shifts: shifts.map((s) => ({
          id: s.id,
          branchId: s.branch_id,
          name: s.name,
          startsAt: s.starts_at.slice(0, 5),
          endsAt: s.ends_at.slice(0, 5),
          graceMinutes: s.grace_minutes,
          fullDayMinutes: s.full_day_minutes,
        })),
        leaveTypes: types.map((t) => ({
          id: t.id,
          code: t.code,
          name: t.name,
          paid: t.paid,
          annualDays: n(t.annual_days),
          carryForwardMax: n(t.carry_forward_max),
          allowHalfDay: t.allow_half_day,
          active: t.active,
        })),
      };
    });
  }

  @Put('settings')
  @RequirePermission(HR.MANAGE)
  async saveSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        leaveYearStartMonth: z.number().int().min(1).max(12),
        latesPerHalfDay: z.number().int().min(0).max(31),
        absentIsLop: z.boolean(),
      }),
      body,
    );
    this.tenantWide(ctx);
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const values = {
        leave_year_start_month: b.leaveYearStartMonth,
        lates_per_half_day: b.latesPerHalfDay,
        absent_is_lop: b.absentIsLop,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.hr_setting')
        .values({ tenant_id: tenant.tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hr.settings_updated',
        { type: 'hr_setting', id: tenant.tenantId },
        b,
      );
      return this.hr.settings(trx, tenant);
    });
  }

  @Post('shifts')
  @RequirePermission(HR.MANAGE)
  async createShift(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(shiftBody, body);
    this.authz.authorize(ctx, HR.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      const row = await trx
        .insertInto('app.shift')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          starts_at: b.startsAt,
          ends_at: b.endsAt,
          grace_minutes: b.graceMinutes,
          full_day_minutes: b.fullDayMinutes ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(uniqueName);
      await this.audit.record(trx, ctx, 'hr.shift_created', { type: 'shift', id: row.id }, b);
      return { id: row.id };
    });
  }

  @Put('shifts/:shiftId')
  @RequirePermission(HR.MANAGE)
  async updateShift(
    @Param('shiftId') shiftId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, shiftId);
    const b = parse(shiftBody, body);
    return this.db.run(ctx, async (trx) => {
      const s = await this.shift(ctx, trx, id);
      if (s.branch_id !== b.branchId)
        throw badRequest('branch_fixed', 'A shift stays in its branch');
      await trx
        .updateTable('app.shift')
        .set({
          name: b.name,
          starts_at: b.startsAt,
          ends_at: b.endsAt,
          grace_minutes: b.graceMinutes,
          full_day_minutes: b.fullDayMinutes ?? null,
        })
        .where('id', '=', id)
        .execute()
        .catch(uniqueName);
      await this.audit.record(trx, ctx, 'hr.shift_updated', { type: 'shift', id }, b);
      return { id };
    });
  }

  @Delete('shifts/:shiftId')
  @RequirePermission(HR.MANAGE)
  @HttpCode(204)
  async archiveShift(@Param('shiftId') shiftId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, shiftId);
    await this.db.run(ctx, async (trx) => {
      await this.shift(ctx, trx, id);
      await trx
        .updateTable('app.shift')
        .set({ archived_at: new Date() })
        .where('id', '=', id)
        .execute();
      await trx
        .updateTable('app.staff')
        .set({ shift_id: null })
        .where('shift_id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'hr.shift_archived', { type: 'shift', id });
    });
  }

  @Put('staff/:staffId/shift')
  @RequirePermission(HR.MANAGE)
  async assignShift(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const b = parse(z.object({ shiftId: uuid.nullable() }), body);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, HR.MANAGE);
      if (b.shiftId) {
        const shift = await this.shift(ctx, trx, b.shiftId);
        if (shift.branch_id !== s.branch_id || shift.archived_at)
          throw badRequest('shift_branch', "Pick a shift from the staff member's branch");
      }
      await trx
        .updateTable('app.staff')
        .set({ shift_id: b.shiftId })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'hr.shift_assigned', { type: 'staff', id }, b);
      return { shiftId: b.shiftId };
    });
  }

  @Put('branches/:branchId/geofence')
  @RequirePermission(HR.MANAGE)
  async geofence(
    @Param('branchId') branchId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, branchId);
    const b = parse(
      z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        radiusM: z.number().int().min(20).max(5000),
        mode: z.enum(['off', 'flag', 'require']),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const branch = await trx
        .selectFrom('app.branch')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!branch) throw notFound('Branch');
      this.authz.authorize(ctx, HR.MANAGE, { branchId: id });
      const values = {
        latitude: b.latitude,
        longitude: b.longitude,
        radius_m: b.radiusM,
        mode: b.mode,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.branch_geofence')
        .values({ branch_id: id, tenant_id: requireTenant(ctx).tenantId, ...values })
        .onConflict((oc) => oc.column('branch_id').doUpdateSet(values))
        .execute();
      await this.audit.record(trx, ctx, 'hr.geofence_updated', { type: 'branch', id }, b);
      return b;
    });
  }

  // ---------------------------------------------------------------- documents (§6)

  /** Contracts that have expired or expire within 60 days, for staff in scope. */
  @Get('contracts/expiring')
  @RequirePermission(HR.MANAGE)
  async expiring(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const today = this.hr.localNow(ctx).date;
      const rows = await trx
        .selectFrom('app.document as d')
        .innerJoin('app.staff as st', 'st.id', 'd.staff_id')
        .select([
          'd.id',
          'd.title',
          'd.expires_on',
          'st.id as staff_id',
          'st.full_name',
          'st.branch_id',
          'st.department_id',
        ])
        .where('d.category', '=', 'contract')
        .where('d.deleted_at', 'is', null)
        .where('d.expires_on', 'is not', null)
        .where('d.expires_on', '<=', addDays(today, CONTRACT_WARNING_DAYS))
        .where('st.status', '=', 'active')
        .orderBy('d.expires_on')
        .execute();
      return {
        today,
        contracts: rows
          .filter((r) =>
            this.authz.can(ctx, HR.MANAGE, {
              branchId: r.branch_id,
              departmentIds: r.department_id ? [r.department_id] : [],
            }),
          )
          .map((r) => ({
            documentId: r.id,
            title: r.title,
            expiresOn: r.expires_on,
            expired: r.expires_on! < today,
            staffId: r.staff_id,
            name: r.full_name,
          })),
      };
    });
  }

  // ---------------------------------------------------------------- appraisals (§6)

  @Post('staff/:staffId/appraisals')
  @RequirePermission(HR.MANAGE)
  async createAppraisal(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const b = parse(appraisalBody, body);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, HR.MANAGE);
      if (s.user_id === requireSession(ctx).userId)
        throw new AppError(403, 'self_appraisal', 'Someone else must write your appraisal');
      const reviewer = await trx
        .selectFrom('app.staff')
        .select('full_name')
        .where('membership_id', '=', ctx.member!.membershipId)
        .executeTakeFirst();
      const row = await trx
        .insertInto('app.appraisal')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          staff_id: id,
          period: b.period,
          reviewer_user_id: requireSession(ctx).userId,
          reviewer_name: reviewer?.full_name ?? 'Reviewer',
          rating: b.rating ?? null,
          strengths: b.strengths || null,
          improvements: b.improvements || null,
          goals: b.goals || null,
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'hr.appraisal_created',
        { type: 'appraisal', id: row.id },
        { staffId: id, period: b.period },
      );
      return appraisalView(row);
    });
  }

  @Put('appraisals/:appraisalId')
  @RequirePermission(HR.MANAGE)
  async updateAppraisal(
    @Param('appraisalId') appraisalId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, appraisalId);
    const b = parse(appraisalBody, body);
    return this.db.run(ctx, async (trx) => {
      const a = await this.appraisal(ctx, trx, id, 'manage');
      if (a.status !== 'draft')
        throw conflict('appraisal_shared', 'A shared appraisal cannot be changed');
      const row = await trx
        .updateTable('app.appraisal')
        .set({
          period: b.period,
          rating: b.rating ?? null,
          strengths: b.strengths || null,
          improvements: b.improvements || null,
          goals: b.goals || null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, 'hr.appraisal_updated', { type: 'appraisal', id });
      return appraisalView(row);
    });
  }

  @Post('appraisals/:appraisalId/share')
  @RequirePermission(HR.MANAGE)
  @HttpCode(200)
  async shareAppraisal(@Param('appraisalId') appraisalId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, appraisalId);
    return this.db.run(ctx, async (trx) => {
      const a = await this.appraisal(ctx, trx, id, 'manage');
      if (a.status !== 'draft')
        throw conflict('appraisal_shared', 'This appraisal is already shared');
      if (a.rating === null) throw badRequest('rating_required', 'Give a rating before sharing');
      const row = await trx
        .updateTable('app.appraisal')
        .set({ status: 'shared', shared_at: new Date(), updated_at: new Date() })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, 'hr.appraisal_shared', { type: 'appraisal', id });
      return appraisalView(row);
    });
  }

  /** The staff member reads and acknowledges a shared appraisal, with an optional comment. */
  @Post('appraisals/:appraisalId/acknowledge')
  @RequirePermission(HR.VIEW)
  @HttpCode(200)
  async acknowledge(
    @Param('appraisalId') appraisalId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, appraisalId);
    const b = parse(z.object({ comment: optText(2000) }), body ?? {});
    return this.db.run(ctx, async (trx) => {
      const a = await this.appraisal(ctx, trx, id, 'own');
      if (a.status !== 'shared')
        throw conflict('appraisal_not_shared', 'Only a shared appraisal can be acknowledged');
      const row = await trx
        .updateTable('app.appraisal')
        .set({
          status: 'acknowledged',
          acknowledged_at: new Date(),
          staff_comment: b.comment || null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, ctx, 'hr.appraisal_acknowledged', { type: 'appraisal', id });
      return appraisalView(row);
    });
  }

  // ---------------------------------------------------------------- helpers

  private tenantWide(ctx: RequestContext) {
    if (!this.authz.can(ctx, HR.MANAGE, { branchId: null }))
      throw new AppError(
        403,
        'tenant_scope_required',
        'This setting applies to the whole organisation',
      );
  }

  private async shift(ctx: RequestContext, trx: TenantTrx, id: string) {
    const s = await trx.selectFrom('app.shift').selectAll().where('id', '=', id).executeTakeFirst();
    if (!s) throw notFound('Shift');
    this.authz.authorize(ctx, HR.MANAGE, { branchId: s.branch_id });
    return s;
  }

  private shiftOf(trx: TenantTrx, s: Pick<StaffRow, 'shift_id'>) {
    return this.hr.shiftOf(trx, s);
  }

  /** Geofence result for a location fix; `require` refuses check-in outside or without one. */
  private async place(
    trx: TenantTrx,
    branchId: string,
    location: { latitude: number; longitude: number; accuracyM: number } | null,
  ) {
    const fence = await trx
      .selectFrom('app.branch_geofence')
      .selectAll()
      .where('branch_id', '=', branchId)
      .executeTakeFirst();
    const base = {
      latitude: location?.latitude ?? null,
      longitude: location?.longitude ?? null,
      accuracy_m: location ? Math.round(location.accuracyM) : null,
      distance_m: null as number | null,
      outside_geofence: false,
    };
    if (!fence || fence.mode === 'off') return base;
    if (!location && fence.mode === 'require')
      throw badRequest('location_required', 'Allow location access to check in at this branch');
    const r = fenceCheck(
      { latitude: fence.latitude, longitude: fence.longitude, radiusM: fence.radius_m },
      location
        ? {
            latitude: location.latitude,
            longitude: location.longitude,
            accuracyM: location.accuracyM,
          }
        : null,
    );
    if (!r.inside && fence.mode === 'require')
      throw new AppError(403, 'outside_geofence', 'You are not at the branch', {
        distanceM: r.distanceM,
      });
    return { ...base, distance_m: r.distanceM, outside_geofence: !r.inside };
  }

  private async dayRow(trx: TenantTrx, staffId: string, date: string, lock = false) {
    const q = trx
      .selectFrom('app.staff_attendance')
      .selectAll()
      .where('staff_id', '=', staffId)
      .where('on_date', '=', date);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }

  private monthRows(trx: TenantTrx, staffId: string, periodStart: string) {
    const p = monthPeriod(periodStart);
    return trx
      .selectFrom('app.staff_attendance')
      .selectAll()
      .where('staff_id', '=', staffId)
      .where('on_date', '>=', p.start)
      .where('on_date', '<=', p.end)
      .orderBy('on_date')
      .execute();
  }

  /** Current-year balances for every active type (creating rows on first sight). */
  private async balances(
    trx: TenantTrx,
    tenantId: string,
    s: StaffRow,
    today: string,
    settings: Awaited<ReturnType<HrService['settings']>>,
  ) {
    const yearStart = this.hr.yearStart(today, settings);
    const types = await trx
      .selectFrom('app.leave_type')
      .selectAll()
      .where('active', '=', true)
      .orderBy('code')
      .execute();
    const pending = await trx
      .selectFrom('app.leave_request')
      .select(['leave_type_id', (eb) => eb.fn.sum<string>('days').as('days')])
      .where('staff_id', '=', s.id)
      .where('status', '=', 'pending')
      .where('starts_on', '>=', yearStart)
      .groupBy('leave_type_id')
      .execute();
    const out = [];
    for (const t of types) {
      const pend = n(pending.find((p) => p.leave_type_id === t.id)?.days);
      if (!t.paid) {
        out.push({
          typeId: t.id,
          code: t.code,
          name: t.name,
          paid: false,
          allowHalfDay: t.allow_half_day,
          available: null,
          used: null,
          pending: pend,
          granted: null,
          carried: null,
          adjusted: null,
        });
        continue;
      }
      const b = await this.hr.balance(trx, tenantId, s.id, t, yearStart);
      const total = n(b.granted) + n(b.carried) + n(b.adjusted);
      out.push({
        typeId: t.id,
        code: t.code,
        name: t.name,
        paid: true,
        allowHalfDay: t.allow_half_day,
        granted: n(b.granted),
        carried: n(b.carried),
        adjusted: n(b.adjusted),
        used: n(b.used),
        pending: pend,
        available: total - n(b.used),
      });
    }
    return out;
  }

  private async appraisal(ctx: RequestContext, trx: TenantTrx, id: string, need: 'manage' | 'own') {
    const a = await trx
      .selectFrom('app.appraisal')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Appraisal');
    if (need === 'manage') {
      await this.hr.staff(ctx, trx, a.staff_id, HR.MANAGE);
    } else {
      const me = await this.hr.me(ctx, trx);
      if (me.id !== a.staff_id) throw notFound('Appraisal');
    }
    return a;
  }
}

const appraisalBody = z.object({
  period: text(40),
  rating: z.number().int().min(1).max(5).nullable().optional(),
  strengths: optText(4000),
  improvements: optText(4000),
  goals: optText(4000),
});

function appraisalView(a: {
  id: string;
  period: string;
  reviewer_name: string;
  rating: number | null;
  strengths: string | null;
  improvements: string | null;
  goals: string | null;
  status: string;
  shared_at: Date | null;
  acknowledged_at: Date | null;
  staff_comment: string | null;
}) {
  return {
    id: a.id,
    period: a.period,
    reviewer: a.reviewer_name,
    rating: a.rating,
    strengths: a.strengths,
    improvements: a.improvements,
    goals: a.goals,
    status: a.status,
    sharedAt: a.shared_at?.toISOString() ?? null,
    acknowledgedAt: a.acknowledged_at?.toISOString() ?? null,
    staffComment: a.staff_comment,
  };
}

function summarise(rows: readonly { status: string; late_minutes: number }[]) {
  const count = (st: string) => rows.filter((r) => r.status === st).length;
  return {
    present: count('present'),
    late: count('late'),
    halfDay: count('half_day'),
    absent: count('absent'),
    onLeave: count('on_leave'),
    lateMinutes: rows.reduce((a, r) => a + r.late_minutes, 0),
  };
}

function uniqueName(e: unknown): never {
  if ((e as { code?: string }).code === '23505')
    throw conflict('shift_exists', 'A shift with this name already exists in the branch');
  throw e;
}
