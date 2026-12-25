import { Controller, Get, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { addDays, type Audience, isoWeekday, localDate } from '@edusaas/domain';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuthorizationService } from '../authz/authorization.service';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { parse } from '../common/validation';
import { AudienceService } from '../comms/audience.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const CACHE_MS = 60_000;
const CACHE_MAX = 5000;
const PRESENT = sql`('present', 'late', 'half_day')`;

const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const rate = (present: number, total: number) =>
  total ? Math.round((present / total) * 1000) / 10 : null;

/**
 * One dashboard endpoint (ADR 0011 §11). Every member may call it: it returns only
 * the widgets the caller's grants and plan allow. Each widget is one indexed
 * aggregate; results are cached per member for 60 s (`fresh=1` skips the cache).
 */
@Controller('v1/dashboard')
export class DashboardController {
  private readonly cache = new Map<string, { at: number; value: unknown }>();

  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly people: PeopleService,
    private readonly audience: AudienceService,
  ) {}

  /** Plan and subscription allow reading this module. */
  private entitled(ctx: RequestContext, permission: string) {
    try {
      this.authz.checkEntitlement(requireTenant(ctx), permission);
      return true;
    } catch {
      return false;
    }
  }

  private holds(ctx: RequestContext, permission: string) {
    return this.entitled(ctx, permission) && this.authz.holdsAnywhere(ctx, permission);
  }

  /** Drop a member's cached dashboard (after they change something). */
  invalidate(membershipId: string) {
    for (const k of this.cache.keys()) if (k.startsWith(`${membershipId}:`)) this.cache.delete(k);
  }

  @Get()
  async get(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({ lite: z.enum(['1', '0']).optional(), fresh: z.enum(['1', '0']).optional() }),
      query,
    );
    const member = requireMember(ctx);
    const tenant = requireTenant(ctx);
    const key = `${member.membershipId}:${tenant.tenantId}:${q.lite ?? '0'}`;
    const hit = this.cache.get(key);
    if (hit && q.fresh !== '1' && Date.now() - hit.at < CACHE_MS) return hit.value;
    const value = await this.build(ctx, q.lite === '1');
    if (this.cache.size >= CACHE_MAX) {
      const now = Date.now();
      for (const [k, v] of this.cache) if (now - v.at >= CACHE_MS) this.cache.delete(k);
      if (this.cache.size >= CACHE_MAX) this.cache.clear();
    }
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  private async build(ctx: RequestContext, lite: boolean) {
    const tenant = requireTenant(ctx);
    const today = localDate(new Date(), tenant.timezone);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const [branches, teacher, children, everyone] = await Promise.all([
        this.branchWidgets(ctx, trx, today, lite),
        this.teacherWidget(ctx, trx, tree, today, lite),
        this.childWidgets(ctx, trx, tree, today, lite),
        this.everyoneWidget(ctx, trx, tree, lite),
      ]);
      return {
        asOf: new Date().toISOString(),
        today,
        currency: tenant.currency,
        lite,
        branches,
        teacher,
        children,
        everyone,
      };
    });
  }

  // ------------------------------------------------------------------ organisation and branch

  private async branchWidgets(ctx: RequestContext, trx: TenantTrx, today: string, lite: boolean) {
    if (!this.holds(ctx, 'reports.view')) return null;
    const all = await trx.selectFrom('app.branch').select(['id', 'name']).orderBy('name').execute();
    const branches = all.filter((b) =>
      this.authz.can(ctx, 'reports.view', { branchId: b.id, studentId: NO_STUDENT }),
    );
    if (!branches.length) return null;
    const ids = branches.map((b) => b.id);
    const can = (perm: string) =>
      this.entitled(ctx, perm)
        ? ids.filter((id) => this.authz.can(ctx, perm, { branchId: id, studentId: NO_STUDENT }))
        : [];
    const feeIds = can('fees.reports.view');
    const enquiryIds = can('admissions.view');
    const taskIds = can('service_tasks.view');
    const visitorIds = can('visitors.manage');
    const attendanceIds = can('attendance.view');
    const monthStart = `${today.slice(0, 7)}-01`;
    const any = (list: string[]) => (list.length ? list : ['00000000-0000-0000-0000-000000000000']);

    const [students, staff, attendance, fees, dues, enquiries, tasks, visitors] = await Promise.all(
      [
        sql<{ branch_id: string; n: string }>`
        select branch_id, count(*) as n from app.student
         where status = 'active' and branch_id in (${sql.join(ids)}) group by branch_id`.execute(
          trx,
        ),
        sql<{ branch_id: string; n: string }>`
        select branch_id, count(*) as n from app.staff
         where status = 'active' and branch_id in (${sql.join(ids)}) group by branch_id`.execute(
          trx,
        ),
        sql<{ branch_id: string; present: string; total: string }>`
        select s.branch_id, count(*) filter (where r.status in ${PRESENT}) as present, count(*) as total
          from app.attendance_session s join app.attendance_record r on r.session_id = s.id
         where s.on_date = ${today} and s.kind = 'daily' and s.branch_id in (${sql.join(any(attendanceIds))})
         group by s.branch_id`.execute(trx),
        sql<{ branch_id: string; today: string; month: string }>`
        select branch_id,
               coalesce(sum(amount_minor - refunded_minor) filter (where paid_on = ${today}), 0) as today,
               coalesce(sum(amount_minor - refunded_minor), 0) as month
          from app.fee_payment
         where status = 'succeeded' and paid_on >= ${monthStart} and paid_on <= ${today}
           and branch_id in (${sql.join(any(feeIds))})
         group by branch_id`.execute(trx),
        sql<{ branch_id: string; outstanding: string; defaulters: string }>`
        select branch_id,
               coalesce(sum(owed), 0) as outstanding,
               count(distinct student_id) filter (where due_on < ${today} and owed > 0) as defaulters
          from (select branch_id, student_id, due_on,
                       gross_minor - concession_minor - paid_principal_minor
                       + fine_minor - fine_waived_minor - paid_fine_minor as owed
                  from app.fee_invoice
                 where status in ('open', 'partly_paid') and branch_id in (${sql.join(any(feeIds))})) i
         group by branch_id`.execute(trx),
        sql<{ branch_id: string; n: string }>`
        select branch_id, count(*) as n from app.admission_enquiry
         where stage not in ('admitted', 'rejected', 'withdrawn') and branch_id in (${sql.join(any(enquiryIds))})
         group by branch_id`.execute(trx),
        sql<{ branch_id: string; n: string }>`
        select branch_id, count(*) as n from app.service_task
         where status in ('open', 'in_progress') and branch_id in (${sql.join(any(taskIds))})
         group by branch_id`.execute(trx),
        sql<{ branch_id: string; n: string }>`
        select branch_id, count(*) as n from app.visitor
         where checked_out_at is null and checked_in_at > now() - interval '1 day'
           and branch_id in (${sql.join(any(visitorIds))})
         group by branch_id`.execute(trx),
      ],
    );
    const pick = <T extends { branch_id: string }>(rows: T[], id: string) =>
      rows.find((r) => r.branch_id === id);
    return branches.map((b) => {
      const a = pick(attendance.rows, b.id);
      const f = pick(fees.rows, b.id);
      const d = pick(dues.rows, b.id);
      const out: Record<string, unknown> = {
        branchId: b.id,
        name: b.name,
        students: num(pick(students.rows, b.id)?.n),
        staff: num(pick(staff.rows, b.id)?.n),
      };
      if (attendanceIds.includes(b.id))
        out.attendance = {
          marked: num(a?.total),
          present: num(a?.present),
          rate: rate(num(a?.present), num(a?.total)),
        };
      if (feeIds.includes(b.id))
        out.fees = {
          collectedTodayMinor: num(f?.today),
          collectedMonthMinor: num(f?.month),
          outstandingMinor: num(d?.outstanding),
          defaulters: num(d?.defaulters),
        };
      if (enquiryIds.includes(b.id)) out.openEnquiries = num(pick(enquiries.rows, b.id)?.n);
      if (taskIds.includes(b.id)) out.openTasks = num(pick(tasks.rows, b.id)?.n);
      if (visitorIds.includes(b.id)) out.visitorsInside = num(pick(visitors.rows, b.id)?.n);
      if (lite) delete out.name;
      return out;
    });
  }

  // ------------------------------------------------------------------ teacher

  private async teacherWidget(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    today: string,
    lite: boolean,
  ) {
    const membershipId = requireMember(ctx).membershipId;
    const staff = await trx
      .selectFrom('app.staff')
      .select('id')
      .where('membership_id', '=', membershipId)
      .where('status', '=', 'active')
      .execute();
    if (!staff.length) return null;
    const staffIds = staff.map((s) => s.id);
    const timetable = this.entitled(ctx, 'attendance.view');
    const year = timetable
      ? await trx
          .selectFrom('app.academic_year')
          .select('id')
          .where('is_current', '=', true)
          .executeTakeFirst()
      : undefined;
    const lessons = year
      ? (
          await sql<{
            slot_id: string;
            group_id: string;
            subject: string;
            period: string;
            starts_at: string | null;
            marked: boolean;
          }>`
            select t.id as slot_id, t.group_id, sub.name as subject, p.name as period, p.starts_at::text as starts_at,
                   exists (select 1 from app.attendance_session s join app.attendance_record r on r.session_id = s.id
                            where s.slot_id = t.id and s.on_date = ${today}) as marked
              from app.timetable_slot t
              join app.subject sub on sub.id = t.subject_id
              join app.period p on p.id = t.period_id
             where t.academic_year_id = ${year.id} and t.weekday = ${isoWeekday(today)}
               and t.staff_id in (${sql.join(staffIds)})
             order by p.starts_at nulls last`.execute(trx)
        ).rows
      : [];
    const lms = this.entitled(ctx, 'assignments.manage');
    const [grading, unread] = await Promise.all([
      lms
        ? sql<{ n: string }>`
            select count(*) as n from app.assignment_submission s
              join app.assignment a on a.id = s.assignment_id
             where s.status = 'submitted' and a.created_by_user_id = (select user_id from app.membership where id = ${membershipId})`.execute(
            trx,
          )
        : null,
      sql<{ n: string }>`
        select count(*) as n from app.chat_message m join app.conversation c on c.id = m.conversation_id
         where c.staff_membership_id = ${membershipId} and m.sender_side = 'guardian' and m.hidden_at is null
           and m.created_at > coalesce(c.staff_read_at, '-infinity'::timestamptz)`.execute(trx),
    ]);
    return {
      lessonsToday: lessons.length,
      registersToMark: lessons.filter((l) => !l.marked).length,
      awaitingGrading: lms ? num(grading?.rows[0]?.n) : null,
      unreadMessages: num(unread.rows[0]?.n),
      ...(lite
        ? {}
        : {
            lessons: lessons.map((l) => ({
              slotId: l.slot_id,
              group: tree.get(l.group_id) ? tree.displayName(l.group_id) : '',
              groupId: l.group_id,
              subject: l.subject,
              period: l.period,
              startsAt: l.starts_at?.slice(0, 5) ?? null,
              marked: l.marked,
            })),
          }),
    };
  }

  // ------------------------------------------------------------------ parent and student

  private async childWidgets(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    today: string,
    lite: boolean,
  ) {
    const s = requireMember(ctx).subject;
    const ids = [...new Set([...s.studentIds, ...s.childStudentIds])];
    if (!ids.length) return null;
    const students = await trx
      .selectFrom('app.student')
      .select(['id', 'full_name', 'group_id'])
      .where('id', 'in', ids)
      .where('status', '=', 'active')
      .execute();
    if (!students.length) return null;
    const sids = students.map((x) => x.id);
    const from30 = addDays(today, -29);
    const week = addDays(today, 7);
    const canFees = this.entitled(ctx, 'fees.view');
    const canLms = this.entitled(ctx, 'lms.view');
    const canResults = this.entitled(ctx, 'results.view');
    const canAttendance = this.entitled(ctx, 'attendance.view');
    const groupChains = new Map(
      students.map((x) => [
        x.id,
        tree.get(x.group_id) ? tree.chain(x.group_id).map((g) => g.id) : [x.group_id],
      ]),
    );
    const allGroups = [...new Set([...groupChains.values()].flat())];

    const [att, fees, homework, results] = await Promise.all([
      canAttendance
        ? sql<{ student_id: string; today: string | null; present: string; total: string }>`
            select r.student_id,
                   max(r.status) filter (where s.on_date = ${today}) as today,
                   count(*) filter (where r.status in ${PRESENT}) as present, count(*) as total
              from app.attendance_record r join app.attendance_session s on s.id = r.session_id
             where r.student_id in (${sql.join(sids)}) and s.kind = 'daily' and s.on_date between ${from30} and ${today}
             group by r.student_id`.execute(trx)
        : null,
      canFees
        ? sql<{ student_id: string; due: string; overdue: string }>`
            select student_id,
                   coalesce(sum(owed), 0) as due,
                   coalesce(sum(owed) filter (where due_on < ${today}), 0) as overdue
              from (select student_id, due_on,
                           gross_minor - concession_minor - paid_principal_minor
                           + fine_minor - fine_waived_minor - paid_fine_minor as owed
                      from app.fee_invoice
                     where status in ('open', 'partly_paid') and student_id in (${sql.join(sids)})) i
             group by student_id`.execute(trx)
        : null,
      canLms && allGroups.length
        ? sql<{
            id: string;
            group_id: string;
            title: string;
            due_at: Date;
            submitted: string | null;
          }>`
            select a.id, a.group_id, a.title, a.due_at,
                   (select string_agg(x.student_id::text, ',') from app.assignment_submission x where x.assignment_id = a.id
                     and x.student_id in (${sql.join(sids)}) and x.status <> 'returned') as submitted
              from app.assignment a
             where a.status = 'published' and a.group_id in (${sql.join(allGroups)})
               and a.due_at >= now() and a.due_at < ${new Date(`${week}T23:59:59Z`)}
             order by a.due_at limit 100`.execute(trx)
        : null,
      canResults
        ? sql<{
            student_id: string;
            name: string;
            percentage: string | null;
            grade: string | null;
            published_at: Date;
          }>`
            select distinct on (r.student_id) r.student_id, rs.name, r.percentage, r.grade, rs.published_at
              from app.result r join app.result_set rs on rs.id = r.result_set_id and r.revision = rs.published_revision
             where r.student_id in (${sql.join(sids)}) and rs.status = 'published'
             order by r.student_id, rs.published_at desc`.execute(trx)
        : null,
    ]);

    return students.map((st) => {
      const a = att?.rows.find((r) => r.student_id === st.id);
      const f = fees?.rows.find((r) => r.student_id === st.id);
      const chain = groupChains.get(st.id) ?? [];
      const hw = (homework?.rows ?? []).filter(
        (h) => chain.includes(h.group_id) && !(h.submitted ?? '').split(',').includes(st.id),
      );
      const r = results?.rows.find((x) => x.student_id === st.id);
      const visible = (perm: string) =>
        this.authz.can(ctx, perm, { ...tree.target(st.group_id), studentId: st.id });
      return {
        studentId: st.id,
        name: st.full_name,
        self: s.studentIds.includes(st.id),
        attendance:
          canAttendance && visible('attendance.view')
            ? { today: a?.today ?? null, rate30: rate(num(a?.present), num(a?.total)) }
            : null,
        fees:
          canFees && visible('fees.view')
            ? { dueMinor: num(f?.due), overdueMinor: num(f?.overdue) }
            : null,
        homeworkDue:
          canLms && visible('lms.view')
            ? lite
              ? hw.length
              : hw.map((h) => ({ id: h.id, title: h.title, dueAt: h.due_at }))
            : null,
        latestResult:
          canResults && visible('results.view') && r
            ? {
                name: r.name,
                percentage: r.percentage === null ? null : Number(r.percentage),
                grade: r.grade,
                publishedAt: r.published_at,
              }
            : null,
      };
    });
  }

  // ------------------------------------------------------------------ everyone

  private async everyoneWidget(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    lite: boolean,
  ) {
    if (!this.holds(ctx, 'notices.view')) return null;
    const membershipId = requireMember(ctx).membershipId;
    const since = new Date(Date.now() - 30 * 86_400_000);
    const [notices, events, ptm] = await Promise.all([
      sql<{
        id: string;
        branch_id: string | null;
        group_id: string | null;
        audience: Audience[];
        kind: string;
      }>`
        select n.id, n.branch_id, n.group_id, n.audience, n.kind from app.notice n
         where n.status = 'published' and n.published_at > ${since}
           and not exists (select 1 from app.notice_read r where r.notice_id = n.id and r.membership_id = ${membershipId})
         order by n.published_at desc limit 300`.execute(trx),
      sql<{
        id: string;
        title: string;
        kind: string;
        branch_id: string | null;
        group_id: string | null;
        audience: Audience[];
        starts_at: Date;
        all_day: boolean;
      }>`
        select id, title, kind, branch_id, group_id, audience, starts_at, all_day from app.calendar_event
         where cancelled_at is null and ends_at >= now() and starts_at < now() + interval '14 days'
         order by starts_at limit 100`.execute(trx),
      sql<{ id: string; event_id: string; title: string; starts_at: Date; student: string | null }>`
        select p.id, p.event_id, e.title, p.starts_at, s.full_name as student
          from app.ptm_slot p join app.calendar_event e on e.id = p.event_id
          left join app.student s on s.id = p.student_id
         where (p.booked_by_membership_id = ${membershipId} or (p.staff_membership_id = ${membershipId} and p.student_id is not null))
           and p.starts_at >= now() and e.cancelled_at is null
         order by p.starts_at limit 20`.execute(trx),
    ]);
    const see = (i: { branch_id: string | null; group_id: string | null; audience: Audience[] }) =>
      this.audience.canSee(
        ctx,
        tree,
        { branchId: i.branch_id, groupId: i.group_id, audience: i.audience },
        'notices.view',
      );
    const unread = notices.rows.filter(see);
    const upcoming = events.rows.filter(see);
    return {
      unreadNotices: unread.filter((n) => n.kind === 'notice').length,
      unreadPosts: unread.filter((n) => n.kind === 'post').length,
      upcomingEvents: lite
        ? upcoming.length
        : upcoming.slice(0, 5).map((e) => ({
            id: e.id,
            title: e.title,
            kind: e.kind,
            startsAt: e.starts_at,
            allDay: e.all_day,
          })),
      ptmBookings: lite
        ? ptm.rows.length
        : ptm.rows.map((p) => ({
            slotId: p.id,
            eventId: p.event_id,
            title: p.title,
            startsAt: p.starts_at,
            student: p.student,
          })),
    };
  }
}
