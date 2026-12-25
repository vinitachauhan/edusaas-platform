import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { isoWeekday, localDate } from '@edusaas/domain';
import {
  datesBetween,
  lateMinutes,
  leaveYearStart,
  statusAfterCheckOut,
  type ShiftRule,
} from '@edusaas/payroll';
import type { Target } from '@edusaas/permissions';
import { AuthorizationService } from '../authz/authorization.service';
import { notFound } from '../common/errors';
import {
  requireMember,
  requireTenant,
  type RequestContext,
  type TenantInfo,
} from '../common/request-context';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export const HR = {
  VIEW: 'hr.staff_attendance.view',
  MARK: 'hr.staff_attendance.mark',
  REQUEST: 'hr.leave.request',
  APPROVE: 'hr.leave.approve',
  MANAGE: 'hr.manage',
} as const;

/** Never a real student: keeps linked_children grants from matching a staff record. */
const NO_STUDENT = '00000000-0000-0000-0000-000000000000';
/** Never a real user: a staff record without an account matches no self grant. */
const NO_USER = '00000000-0000-0000-0000-000000000000';

export interface StaffRow {
  id: string;
  branch_id: string;
  department_id: string | null;
  membership_id: string | null;
  user_id: string | null;
  full_name: string;
  employee_no: string | null;
  designation: string | null;
  joined_on: string | null;
  left_on: string | null;
  status: 'active' | 'left';
  shift_id: string | null;
}

export interface HrSettings {
  leaveYearStartMonth: number;
  latesPerHalfDay: number;
  absentIsLop: boolean;
}

export const n = (v: string | number | null | undefined) => Number(v ?? 0);

export function rule(
  s: { starts_at: string; grace_minutes: number; full_day_minutes: number | null } | null,
): ShiftRule | null {
  return s
    ? { startsAt: s.starts_at, graceMinutes: s.grace_minutes, fullDayMinutes: s.full_day_minutes }
    : null;
}

/** How a device punch landed on a staff day (ADR 0014 section 1). */
export type StaffPunchOutcome =
  { result: 'applied'; date: string; status: string } | { result: 'ignored'; reason: string };

/** Punches older than this are refused: payroll for the month may be final. */
const PUNCH_MAX_AGE_DAYS = 31;

/** Shared lookups for staff attendance, leave, appraisals and payroll (ADR 0013). */
@Injectable()
export class HrService {
  constructor(private readonly authz: AuthorizationService) {}

  /** A staff record as an authorization target: its branch, department and account. */
  target(s: Pick<StaffRow, 'branch_id' | 'department_id' | 'user_id'>): Target {
    return {
      branchId: s.branch_id,
      departmentIds: s.department_id ? [s.department_id] : [],
      userId: s.user_id ?? NO_USER,
      studentId: NO_STUDENT,
    };
  }

  staffQuery(trx: TenantTrx) {
    return trx
      .selectFrom('app.staff as st')
      .leftJoin('app.membership as m', 'm.id', 'st.membership_id')
      .select([
        'st.id',
        'st.branch_id',
        'st.department_id',
        'st.membership_id',
        'm.user_id',
        'st.full_name',
        'st.employee_no',
        'st.designation',
        'st.joined_on',
        'st.left_on',
        'st.status',
        'st.shift_id',
      ]);
  }

  /** The staff record, if the caller holds `permission` over it; another tenant's id is a 404. */
  async staff(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const s = (await this.staffQuery(trx).where('st.id', '=', id).executeTakeFirst()) as
      StaffRow | undefined;
    if (!s) throw notFound('Staff member');
    this.authz.authorize(ctx, permission, this.target(s));
    return s;
  }

  /** The caller's own staff record. */
  async me(ctx: RequestContext, trx: TenantTrx): Promise<StaffRow> {
    const s = (await this.staffQuery(trx)
      .where('st.membership_id', '=', requireMember(ctx).membershipId)
      .executeTakeFirst()) as StaffRow | undefined;
    if (!s) throw notFound('Staff record');
    return s;
  }

  async myOptional(ctx: RequestContext, trx: TenantTrx): Promise<StaffRow | null> {
    if (!ctx.member) return null;
    return ((await this.staffQuery(trx)
      .where('st.membership_id', '=', ctx.member.membershipId)
      .executeTakeFirst()) ?? null) as StaffRow | null;
  }

  async settings(trx: TenantTrx, tenant: TenantInfo): Promise<HrSettings> {
    const row = await trx.selectFrom('app.hr_setting').selectAll().executeTakeFirst();
    return {
      // India's leave year usually follows the financial year; the US one the calendar year.
      leaveYearStartMonth: row?.leave_year_start_month ?? (tenant.country === 'IN' ? 4 : 1),
      latesPerHalfDay: row?.lates_per_half_day ?? 0,
      absentIsLop: row?.absent_is_lop ?? true,
    };
  }

  /** The tenant's local date and minute of the day, from the server clock. */
  localNow(ctx: RequestContext, at = new Date()) {
    const tz = requireTenant(ctx).timezone;
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(at);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    return { date: localDate(at, tz), minute: get('hour') * 60 + get('minute') };
  }

  /** Dates the branch works between two dates (weekly days, holidays, extra working days). */
  async workingDates(trx: TenantTrx, branchId: string, from: string, to: string) {
    const branch = await trx
      .selectFrom('app.branch')
      .select('working_days')
      .where('id', '=', branchId)
      .executeTakeFirst();
    if (!branch) throw notFound('Branch');
    const marks = await trx
      .selectFrom('app.holiday')
      .select(['kind', 'starts_on', 'ends_on'])
      .where((eb) => eb.or([eb('branch_id', '=', branchId), eb('branch_id', 'is', null)]))
      .where('starts_on', '<=', to)
      .where('ends_on', '>=', from)
      .execute();
    return datesBetween(from, to).filter((d) => {
      const on = marks.filter((h) => h.starts_on <= d && h.ends_on >= d);
      if (on.some((h) => h.kind !== 'extra_working_day')) return false;
      if (on.some((h) => h.kind === 'extra_working_day')) return true;
      return branch.working_days.includes(isoWeekday(d));
    });
  }

  /**
   * Active members holding `permission` with a scope that covers the staff member
   * (tenant, their branch or branch set, or their department).
   */
  async holdersFor(
    trx: TenantTrx,
    permission: string,
    s: Pick<StaffRow, 'branch_id' | 'department_id'>,
  ): Promise<string[]> {
    const rows = await trx
      .selectFrom('app.role_assignment as ra')
      .innerJoin('app.role_permission as rp', (j) =>
        j.onRef('rp.role_id', '=', 'ra.role_id').on('rp.permission_key', '=', permission),
      )
      .innerJoin('app.role as r', 'r.id', 'ra.role_id')
      .innerJoin('app.membership as m', 'm.id', 'ra.membership_id')
      .select([
        'ra.membership_id',
        'ra.scope_type',
        'ra.branch_id',
        'ra.branch_ids',
        'ra.department_id',
      ])
      .where('r.enabled', '=', true)
      .where('m.status', '=', 'active')
      .execute();
    const covers = (r: (typeof rows)[number]) => {
      switch (r.scope_type) {
        case 'tenant':
          return true;
        case 'branch':
          return r.branch_id === s.branch_id;
        case 'branch_set':
          return (r.branch_ids ?? []).includes(s.branch_id);
        case 'department':
          return !!s.department_id && r.department_id === s.department_id;
        default:
          return false;
      }
    };
    return [...new Set(rows.filter(covers).map((r) => r.membership_id))];
  }

  /**
   * The balance row for a staff member, leave type and leave year, created on first use
   * with the year's grant and the capped carry from the year before (ADR 0013 §2).
   * Locked for the rest of the transaction.
   */
  async balance(
    trx: TenantTrx,
    tenantId: string,
    staffId: string,
    type: { id: string; annual_days: string; carry_forward_max: string },
    yearStart: string,
  ) {
    const find = () =>
      trx
        .selectFrom('app.leave_balance')
        .selectAll()
        .where('staff_id', '=', staffId)
        .where('leave_type_id', '=', type.id)
        .where('year_start', '=', yearStart)
        .forUpdate()
        .executeTakeFirst();
    const existing = await find();
    if (existing) return existing;
    const prevStart = sql<string>`(${yearStart}::date - interval '1 year')::date`;
    const prev = await trx
      .selectFrom('app.leave_balance')
      .select(['granted', 'carried', 'adjusted', 'used'])
      .where('staff_id', '=', staffId)
      .where('leave_type_id', '=', type.id)
      .where('year_start', '=', prevStart)
      .executeTakeFirst();
    const left = prev
      ? Math.max(0, n(prev.granted) + n(prev.carried) + n(prev.adjusted) - n(prev.used))
      : 0;
    await trx
      .insertInto('app.leave_balance')
      .values({
        tenant_id: tenantId,
        staff_id: staffId,
        leave_type_id: type.id,
        year_start: yearStart,
        granted: type.annual_days,
        carried: Math.min(left, n(type.carry_forward_max)),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'staff_id', 'leave_type_id', 'year_start']).doNothing(),
      )
      .execute();
    return (await find())!;
  }

  yearStart(date: string, settings: HrSettings) {
    return leaveYearStart(date, settings.leaveYearStartMonth);
  }

  async shiftOf(trx: TenantTrx, s: { shift_id?: string | null }) {
    if (!s.shift_id) return null;
    return (
      (await trx
        .selectFrom('app.shift')
        .selectAll()
        .where('id', '=', s.shift_id)
        .where('archived_at', 'is', null)
        .executeTakeFirst()) ?? null
    );
  }

  /**
   * One punch from an attendance terminal. The first punch of the local day is the
   * check-in (late marks from the shift, as in the app), the last is the check-out.
   * Days already recorded in the app, by hand or as leave are left alone.
   */
  async applyDevicePunch(
    ctx: RequestContext,
    trx: TenantTrx,
    staff: StaffRow & { shift_id?: string | null },
    at: Date,
  ): Promise<StaffPunchOutcome> {
    if (staff.status !== 'active') return { result: 'ignored', reason: 'staff_inactive' };
    if (at.getTime() > Date.now() + 5 * 60_000) return { result: 'ignored', reason: 'future' };
    if (Date.now() - at.getTime() > PUNCH_MAX_AGE_DAYS * 86_400_000)
      return { result: 'ignored', reason: 'too_old' };
    const local = this.localNow(ctx, at);
    const row = await trx
      .selectFrom('app.staff_attendance')
      .selectAll()
      .where('staff_id', '=', staff.id)
      .where('on_date', '=', local.date)
      .forUpdate()
      .executeTakeFirst();
    if (row && row.source !== 'device')
      return { result: 'ignored', reason: row.source === 'leave' ? 'on_leave' : 'already_marked' };
    const shift = rule(await this.shiftOf(trx, staff));
    const tenantId = requireTenant(ctx).tenantId;
    const userId = ctx.session?.userId ?? null;

    const inAt = row?.check_in_at && row.check_in_at <= at ? row.check_in_at : at;
    const candidates = [row?.check_in_at, row?.check_out_at, at].filter(
      (d): d is Date => !!d && d.getTime() !== inAt.getTime(),
    );
    const outAt = candidates.length
      ? new Date(Math.max(...candidates.map((d) => d.getTime())))
      : null;
    const late = lateMinutes(shift, this.localNow(ctx, inAt).minute);
    const base = late > 0 ? 'late' : 'present';
    // A second punch within a minute of the first is the same tap, not a check-out.
    const out = outAt && outAt.getTime() - inAt.getTime() >= 60_000 ? outAt : null;
    const worked = out ? Math.round((out.getTime() - inAt.getTime()) / 60_000) : null;
    const status = (worked !== null ? statusAfterCheckOut(shift, base, worked) : base) as
      'present' | 'late' | 'half_day';
    const values = {
      status,
      source: 'device' as const,
      check_in_at: inAt,
      check_out_at: out,
      late_minutes: late,
      worked_minutes: worked,
      marked_by_user_id: userId,
      updated_at: new Date(),
    };
    if (row)
      await trx
        .updateTable('app.staff_attendance')
        .set(values)
        .where('staff_id', '=', staff.id)
        .where('on_date', '=', local.date)
        .execute();
    else
      await trx
        .insertInto('app.staff_attendance')
        .values({
          tenant_id: tenantId,
          staff_id: staff.id,
          branch_id: staff.branch_id,
          on_date: local.date,
          ...values,
        })
        .execute();
    return { result: 'applied', date: local.date, status };
  }
}
