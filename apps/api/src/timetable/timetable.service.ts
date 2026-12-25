import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { findClashes, isoWeekday, timesOverlap, type Clash, type SlotLike } from '@edusaas/domain';
import { AppError, badRequest, notFound } from '../common/errors';
import { requireMember, type RequestContext } from '../common/request-context';
import type { GroupTree } from '../org/group-tree';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export interface SlotRow {
  id: string;
  branch_id: string;
  academic_year_id: string;
  group_id: string;
  period_id: string;
  weekday: number;
  subject_id: string;
  staff_id: string | null;
  room_id: string | null;
  period_name: string;
  starts_at: string;
  ends_at: string;
  subject_name: string;
  staff_name: string | null;
  room_name: string | null;
}

export interface SlotFilter {
  /** Required unless `ids` is given. */
  yearId?: string;
  ids?: string[];
  groupIds?: string[];
  staffId?: string;
  roomId?: string;
  weekday?: number;
  branchId?: string;
}

/** The staff record of the signed-in member, if they are staff. */
export async function myStaffId(trx: TenantTrx, ctx: RequestContext): Promise<string | null> {
  const row = await trx
    .selectFrom('app.staff')
    .select('id')
    .where('membership_id', '=', requireMember(ctx).membershipId)
    .where('status', '=', 'active')
    .executeTakeFirst();
  return row?.id ?? null;
}

const short = (t: string) => t.slice(0, 5);

/**
 * Timetable lookups shared by the timetable, substitution and attendance routes
 * (ADR 0008 §1–2): slots with their period times and names, clash checks, the
 * working-day rule and "who teaches this slot on this date".
 */
@Injectable()
export class TimetableService {
  async currentYear(trx: TenantTrx, yearId?: string | null): Promise<string> {
    const q = trx.selectFrom('app.academic_year').select('id');
    const row = await (
      yearId ? q.where('id', '=', yearId) : q.where('is_current', '=', true)
    ).executeTakeFirst();
    if (!row)
      throw yearId
        ? notFound('Academic year')
        : badRequest('no_current_year', 'Set a current academic year first');
    return row.id;
  }

  async slots(trx: TenantTrx, f: SlotFilter): Promise<SlotRow[]> {
    let q = trx
      .selectFrom('app.timetable_slot as t')
      .innerJoin('app.period as p', 'p.id', 't.period_id')
      .innerJoin('app.subject as s', 's.id', 't.subject_id')
      .leftJoin('app.staff as st', 'st.id', 't.staff_id')
      .leftJoin('app.room as r', 'r.id', 't.room_id')
      .select([
        't.id',
        't.branch_id',
        't.academic_year_id',
        't.group_id',
        't.period_id',
        't.weekday',
        't.subject_id',
        't.staff_id',
        't.room_id',
        'p.name as period_name',
        'p.starts_at',
        'p.ends_at',
        's.name as subject_name',
        'st.full_name as staff_name',
        'r.name as room_name',
      ]);
    if (f.yearId) q = q.where('t.academic_year_id', '=', f.yearId);
    else if (!f.ids) throw new Error('slots() needs a year or ids');
    if (f.ids) q = q.where('t.id', 'in', f.ids.length ? f.ids : [NONE]);
    if (f.groupIds) q = q.where('t.group_id', 'in', f.groupIds.length ? f.groupIds : [NONE]);
    if (f.staffId) q = q.where('t.staff_id', '=', f.staffId);
    if (f.roomId) q = q.where('t.room_id', '=', f.roomId);
    if (f.weekday) q = q.where('t.weekday', '=', f.weekday);
    if (f.branchId) q = q.where('t.branch_id', '=', f.branchId);
    return q.orderBy('t.weekday').orderBy('p.starts_at').execute();
  }

  async slot(trx: TenantTrx, id: string): Promise<SlotRow> {
    const row = (await this.slots(trx, { ids: [id] }))[0];
    if (!row) throw notFound('Timetable slot');
    return row;
  }

  view(s: SlotRow, tree: GroupTree) {
    return {
      id: s.id,
      branchId: s.branch_id,
      academicYearId: s.academic_year_id,
      groupId: s.group_id,
      groupName: tree.displayName(s.group_id),
      weekday: s.weekday,
      periodId: s.period_id,
      periodName: s.period_name,
      startsAt: short(s.starts_at),
      endsAt: short(s.ends_at),
      subjectId: s.subject_id,
      subjectName: s.subject_name,
      staffId: s.staff_id,
      staffName: s.staff_name,
      roomId: s.room_id,
      roomName: s.room_name,
    };
  }

  like(s: SlotRow): SlotLike {
    return {
      id: s.id,
      weekday: s.weekday,
      startsAt: s.starts_at,
      endsAt: s.ends_at,
      groupId: s.group_id,
      staffId: s.staff_id,
      roomId: s.room_id,
    };
  }

  /** Same group, or one contains the other. */
  related(tree: GroupTree) {
    return (a: string, b: string) =>
      a === b || tree.chain(a).some((g) => g.id === b) || tree.chain(b).some((g) => g.id === a);
  }

  /**
   * Serialises timetable writes for one organisation and year, so two editors cannot
   * both pass the clash check (teachers can work in more than one branch).
   */
  async lock(trx: TenantTrx, yearId: string) {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`timetable:${yearId}`}, 0))`.execute(
      trx,
    );
  }

  /** Throws 409 `clash` (with the clashing slots) if `candidate` clashes with the year's slots. */
  async assertNoClash(trx: TenantTrx, tree: GroupTree, candidate: SlotLike, yearId: string) {
    const others = await this.slots(trx, { yearId, weekday: candidate.weekday });
    const clashes = findClashes(
      candidate,
      others.map((o) => this.like(o)),
      this.related(tree),
    );
    if (!clashes.length) return;
    const byId = new Map(others.map((o) => [o.id, o]));
    throw new AppError(409, 'clash', 'This clashes with another lesson', {
      clashes: clashes.map((c: Clash) => ({
        reasons: c.reasons,
        slot: this.view(byId.get(c.slotId)!, tree),
      })),
    });
  }

  /** Whether the branch works on `date` (weekly days, holidays, extra working days). */
  async isWorkingDay(trx: TenantTrx, branchId: string, date: string): Promise<boolean> {
    const branch = await trx
      .selectFrom('app.branch')
      .select('working_days')
      .where('id', '=', branchId)
      .executeTakeFirst();
    if (!branch) throw notFound('Branch');
    const on = await trx
      .selectFrom('app.holiday')
      .select('kind')
      .where((eb) => eb.or([eb('branch_id', '=', branchId), eb('branch_id', 'is', null)]))
      .where('starts_on', '<=', date)
      .where('ends_on', '>=', date)
      .execute();
    if (on.some((h) => h.kind !== 'extra_working_day')) return false;
    if (on.some((h) => h.kind === 'extra_working_day')) return true;
    return branch.working_days.includes(isoWeekday(date));
  }

  /** Who teaches a slot on a date: the substitute, nobody (cancelled) or the timetabled teacher. */
  async teacherOn(trx: TenantTrx, slot: SlotRow, date: string) {
    const sub = await trx
      .selectFrom('app.substitution')
      .select(['id', 'substitute_staff_id', 'cancelled'])
      .where('slot_id', '=', slot.id)
      .where('on_date', '=', date)
      .executeTakeFirst();
    if (sub)
      return {
        staffId: sub.substitute_staff_id,
        cancelled: sub.cancelled,
        substitutionId: sub.id,
      };
    return { staffId: slot.staff_id, cancelled: false, substitutionId: null };
  }

  /**
   * Whether a teacher is free for a slot's time on a date: none of their own lessons
   * overlap (unless covered by someone else or cancelled that day) and they are not
   * already substituting elsewhere at that time.
   */
  async staffBusy(trx: TenantTrx, staffId: string, slot: SlotRow, date: string) {
    const own = (
      await this.slots(trx, { yearId: slot.academic_year_id, staffId, weekday: slot.weekday })
    ).filter(
      (s) => s.id !== slot.id && timesOverlap(s.starts_at, s.ends_at, slot.starts_at, slot.ends_at),
    );
    if (own.length) {
      const away = await trx
        .selectFrom('app.substitution')
        .select('slot_id')
        .where(
          'slot_id',
          'in',
          own.map((s) => s.id),
        )
        .where('on_date', '=', date)
        .execute();
      const covered = new Set(away.map((a) => a.slot_id));
      if (own.some((s) => !covered.has(s.id))) return true;
    }
    const subs = await trx
      .selectFrom('app.substitution as x')
      .innerJoin('app.timetable_slot as t', 't.id', 'x.slot_id')
      .innerJoin('app.period as p', 'p.id', 't.period_id')
      .select(['x.slot_id', 'p.starts_at', 'p.ends_at'])
      .where('x.substitute_staff_id', '=', staffId)
      .where('x.on_date', '=', date)
      .execute();
    return subs.some(
      (s) =>
        s.slot_id !== slot.id && timesOverlap(s.starts_at, s.ends_at, slot.starts_at, slot.ends_at),
    );
  }
}

const NONE = '00000000-0000-0000-0000-000000000000';
