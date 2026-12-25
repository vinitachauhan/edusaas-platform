import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { addDays, daysBetween, localDate, minorDigits } from '@edusaas/domain';
import { NO_STUDENT } from '../attendance/attendance.service';
import type { AuthorizationService } from '../authz/authorization.service';
import { badRequest } from '../common/errors';
import { requireTenant, type RequestContext } from '../common/request-context';
import { isoDate } from '../common/tenant-data';
import { uuid } from '../common/validation';
import { major } from '../fees/fee-common';
import type { GroupTree } from '../org/group-tree';
import type { PeopleService } from '../people/people.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';

export const PERIODS = [
  'today',
  'yesterday',
  'last_7_days',
  'this_month',
  'last_month',
  'custom',
] as const;
export type Period = (typeof PERIODS)[number];
const MAX_DAYS = 366;

/** Report parameters, as strings so a schedule stores them as they came. */
export const reportParams = z
  .object({
    period: z.enum(PERIODS).default('this_month'),
    from: isoDate.optional(),
    to: isoDate.optional(),
    groupId: uuid.optional(),
    branchId: uuid.optional(),
  })
  .strict();
export type ReportParams = z.infer<typeof reportParams>;

export interface ReportEnv {
  ctx: RequestContext;
  trx: TenantTrx;
  tree: GroupTree;
  authz: AuthorizationService;
  people: PeopleService;
  today: string;
}

export interface ReportOutput {
  subtitle: string;
  /** First row is the header. */
  rows: unknown[][];
  numeric: number[];
}

export interface ReportDef {
  key: string;
  title: string;
  description: string;
  /** Checked for entitlement, and gives the rows the caller can see. */
  permission: string;
  /** Which parameters the report takes. */
  params: ('period' | 'groupId' | 'branchId')[];
  run(env: ReportEnv, p: ReportParams): Promise<ReportOutput>;
}

/** The dates a period covers, in the tenant's time zone. */
export function resolvePeriod(p: ReportParams, today: string): { from: string; to: string } {
  const month = today.slice(0, 7);
  switch (p.period) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const y = addDays(today, -1);
      return { from: y, to: y };
    }
    case 'last_7_days':
      return { from: addDays(today, -6), to: today };
    case 'this_month':
      return { from: `${month}-01`, to: today };
    case 'last_month': {
      const end = addDays(`${month}-01`, -1);
      return { from: `${end.slice(0, 7)}-01`, to: end };
    }
    case 'custom': {
      if (!p.from || !p.to) throw badRequest('dates_required', 'Choose the start and end dates');
      if (p.from > p.to) throw badRequest('bad_range', 'The start date is after the end date');
      if (daysBetween(p.from, p.to) > MAX_DAYS)
        throw badRequest('range_too_long', `At most ${MAX_DAYS} days`);
      return { from: p.from, to: p.to };
    }
  }
}

const NONE = '00000000-0000-0000-0000-000000000000';

/** Groups (with descendants) the caller sees with `permission`, optionally under one group. */
function groupsFor(env: ReportEnv, permission: string, groupId?: string): string[] | null {
  const v = env.people.visibility(env.ctx, env.tree, permission);
  let ids: string[] | null = v.all ? null : v.groupIds;
  if (groupId) {
    const sub = env.tree.get(groupId) ? env.tree.descendants(groupId) : [groupId];
    ids = ids ? sub.filter((g) => ids!.includes(g)) : sub;
  }
  return ids;
}

/** Branches the caller holds `permission` over (branch, branch-set or organisation scope). */
async function branchesFor(env: ReportEnv, permission: string, branchId?: string) {
  const rows = await env.trx
    .selectFrom('app.branch')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();
  return rows.filter(
    (b) =>
      (!branchId || b.id === branchId) &&
      env.authz.can(env.ctx, permission, { branchId: b.id, studentId: NO_STUDENT }),
  );
}

/** `col = any(ids)`, or true when the caller sees every group. */
const inList = (col: string, ids: string[] | null) =>
  ids === null ? sql`true` : sql`${sql.ref(col)} = any(${ids.length ? ids : [NONE]}::uuid[])`;
const scopeLabel = (env: ReportEnv, p: ReportParams) =>
  p.groupId && env.tree.get(p.groupId) ? `, ${env.tree.displayName(p.groupId)}` : '';
const pct = (a: number, b: number) => (b ? ((a / b) * 100).toFixed(1) : '');

export const REPORTS: readonly ReportDef[] = [
  {
    key: 'attendance_summary',
    title: 'Attendance summary',
    description: 'Daily attendance by class: days marked, present, absent and the attendance rate.',
    permission: 'attendance.view',
    params: ['period', 'groupId'],
    async run(env, p) {
      const r = resolvePeriod(p, env.today);
      const groups = groupsFor(env, this.permission, p.groupId);
      const { rows } = await sql<{
        group_id: string;
        days: string;
        students: string;
        present: string;
        absent: string;
        late: string;
        total: string;
      }>`
        select s.group_id, count(distinct s.on_date) as days, count(distinct r.student_id) as students,
               count(*) filter (where r.status in ('present', 'half_day')) as present,
               count(*) filter (where r.status = 'absent') as absent,
               count(*) filter (where r.status = 'late') as late,
               count(*) as total
          from app.attendance_session s join app.attendance_record r on r.session_id = s.id
         where s.kind = 'daily' and s.on_date between ${r.from} and ${r.to} and ${inList('s.group_id', groups)}
         group by s.group_id`.execute(env.trx);
      const out = rows
        .map((x) => ({
          ...x,
          name: env.tree.get(x.group_id) ? env.tree.displayName(x.group_id) : '?',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        subtitle: `${r.from} to ${r.to}${scopeLabel(env, p)}`,
        numeric: [1, 2, 3, 4, 5, 6],
        rows: [
          ['Class', 'Days marked', 'Students', 'Present', 'Late', 'Absent', 'Rate %'],
          ...out.map((x) => [
            x.name,
            Number(x.days),
            Number(x.students),
            Number(x.present),
            Number(x.late),
            Number(x.absent),
            pct(Number(x.present) + Number(x.late), Number(x.total)),
          ]),
        ],
      };
    },
  },
  {
    key: 'student_strength',
    title: 'Student strength',
    description: 'Active students by class and gender.',
    permission: 'students.view',
    params: ['groupId'],
    async run(env, p) {
      const groups = groupsFor(env, this.permission, p.groupId);
      const { rows } = await sql<{
        group_id: string;
        female: string;
        male: string;
        other: string;
        total: string;
      }>`
        select group_id,
               count(*) filter (where gender = 'female') as female,
               count(*) filter (where gender = 'male') as male,
               count(*) filter (where gender is null or gender in ('other', 'undisclosed')) as other,
               count(*) as total
          from app.student where status = 'active' and ${inList('group_id', groups)}
         group by group_id`.execute(env.trx);
      const out = rows
        .map((x) => ({
          ...x,
          name: env.tree.get(x.group_id) ? env.tree.displayName(x.group_id) : '?',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const sum = (k: 'female' | 'male' | 'other' | 'total') =>
        out.reduce((s, x) => s + Number(x[k]), 0);
      return {
        subtitle: `As of ${env.today}${scopeLabel(env, p)}`,
        numeric: [1, 2, 3, 4],
        rows: [
          ['Class', 'Girls', 'Boys', 'Other or not stated', 'Total'],
          ...out.map((x) => [
            x.name,
            Number(x.female),
            Number(x.male),
            Number(x.other),
            Number(x.total),
          ]),
          ['Total', sum('female'), sum('male'), sum('other'), sum('total')],
        ],
      };
    },
  },
  {
    key: 'fee_collection',
    title: 'Fee collection',
    description: 'Fees received per day by payment method, net of refunds.',
    permission: 'fees.reports.view',
    params: ['period', 'groupId'],
    async run(env, p) {
      const r = resolvePeriod(p, env.today);
      const groups = groupsFor(env, this.permission, p.groupId);
      const currency = requireTenant(env.ctx).currency;
      const d = minorDigits(currency);
      const { rows } = await sql<{
        paid_on: string;
        receipts: string;
        cash: string;
        online: string;
        other: string;
        total: string;
      }>`
        select to_char(p.paid_on, 'YYYY-MM-DD') as paid_on, count(*) as receipts,
               coalesce(sum(p.amount_minor - p.refunded_minor) filter (where p.method = 'cash'), 0) as cash,
               coalesce(sum(p.amount_minor - p.refunded_minor) filter (where p.method in ('online', 'upi', 'card')), 0) as online,
               coalesce(sum(p.amount_minor - p.refunded_minor) filter (where p.method in ('cheque', 'bank_transfer')), 0) as other,
               coalesce(sum(p.amount_minor - p.refunded_minor), 0) as total
          from app.fee_payment p join app.student s on s.id = p.student_id
         where p.status = 'succeeded' and p.paid_on between ${r.from} and ${r.to} and ${inList('s.group_id', groups)}
         group by p.paid_on order by p.paid_on`.execute(env.trx);
      const sum = (k: 'receipts' | 'cash' | 'online' | 'other' | 'total') =>
        rows.reduce((s, x) => s + Number(x[k]), 0);
      return {
        subtitle: `${r.from} to ${r.to}${scopeLabel(env, p)}, ${currency}`,
        numeric: [1, 2, 3, 4, 5],
        rows: [
          ['Date', 'Receipts', 'Cash', 'Online, UPI, card', 'Cheque, transfer', 'Total'],
          ...rows.map((x) => [
            x.paid_on,
            Number(x.receipts),
            major(Number(x.cash), d),
            major(Number(x.online), d),
            major(Number(x.other), d),
            major(Number(x.total), d),
          ]),
          [
            'Total',
            sum('receipts'),
            major(sum('cash'), d),
            major(sum('online'), d),
            major(sum('other'), d),
            major(sum('total'), d),
          ],
        ],
      };
    },
  },
  {
    key: 'fee_dues',
    title: 'Fee dues by class',
    description: 'Outstanding and overdue fees by class.',
    permission: 'fees.reports.view',
    params: ['groupId'],
    async run(env, p) {
      const groups = groupsFor(env, this.permission, p.groupId);
      const currency = requireTenant(env.ctx).currency;
      const d = minorDigits(currency);
      const { rows } = await sql<{
        group_id: string;
        students: string;
        outstanding: string;
        overdue: string;
      }>`
        select s.group_id, count(distinct i.student_id) as students,
               coalesce(sum(i.owed), 0) as outstanding,
               coalesce(sum(i.owed) filter (where i.due_on < ${env.today}), 0) as overdue
          from (select student_id, due_on,
                       gross_minor - concession_minor - paid_principal_minor + fine_minor - fine_waived_minor - paid_fine_minor as owed
                  from app.fee_invoice where status in ('open', 'partly_paid')) i
          join app.student s on s.id = i.student_id
         where i.owed > 0 and ${inList('s.group_id', groups)}
         group by s.group_id`.execute(env.trx);
      const out = rows
        .map((x) => ({
          ...x,
          name: env.tree.get(x.group_id) ? env.tree.displayName(x.group_id) : '?',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const sum = (k: 'students' | 'outstanding' | 'overdue') =>
        out.reduce((s, x) => s + Number(x[k]), 0);
      return {
        subtitle: `As of ${env.today}${scopeLabel(env, p)}, ${currency}`,
        numeric: [1, 2, 3],
        rows: [
          ['Class', 'Students owing', 'Outstanding', 'Overdue'],
          ...out.map((x) => [
            x.name,
            Number(x.students),
            major(Number(x.outstanding), d),
            major(Number(x.overdue), d),
          ]),
          ['Total', sum('students'), major(sum('outstanding'), d), major(sum('overdue'), d)],
        ],
      };
    },
  },
  {
    key: 'fee_defaulters',
    title: 'Fee defaulters',
    description: 'Students with overdue fees, oldest first.',
    permission: 'fees.reports.view',
    params: ['groupId'],
    async run(env, p) {
      const groups = groupsFor(env, this.permission, p.groupId);
      const currency = requireTenant(env.ctx).currency;
      const d = minorDigits(currency);
      const { rows } = await sql<{
        full_name: string;
        admission_no: string | null;
        group_id: string;
        overdue: string;
        oldest: string;
        invoices: string;
      }>`
        select s.full_name, s.admission_no, s.group_id, sum(i.owed) as overdue,
               to_char(min(i.due_on), 'YYYY-MM-DD') as oldest, count(*) as invoices
          from (select student_id, due_on,
                       gross_minor - concession_minor - paid_principal_minor + fine_minor - fine_waived_minor - paid_fine_minor as owed
                  from app.fee_invoice where status in ('open', 'partly_paid') and due_on < ${env.today}) i
          join app.student s on s.id = i.student_id
         where i.owed > 0 and ${inList('s.group_id', groups)}
         group by s.id order by min(i.due_on), s.full_name limit 5000`.execute(env.trx);
      return {
        subtitle: `As of ${env.today}${scopeLabel(env, p)}, ${currency}`,
        numeric: [3, 4, 6],
        rows: [
          [
            'Student',
            'Admission no.',
            'Class',
            'Overdue',
            'Invoices',
            'Oldest due',
            'Days overdue',
          ],
          ...rows.map((x) => [
            x.full_name,
            x.admission_no,
            env.tree.get(x.group_id) ? env.tree.displayName(x.group_id) : '?',
            major(Number(x.overdue), d),
            Number(x.invoices),
            x.oldest,
            daysBetween(x.oldest, env.today),
          ]),
        ],
      };
    },
  },
  {
    key: 'assignment_completion',
    title: 'Assignment completion',
    description:
      'Published assignments due in the period, with how many students submitted on time, late, or not at all.',
    permission: 'lms.view',
    params: ['period', 'groupId'],
    async run(env, p) {
      const r = resolvePeriod(p, env.today);
      const tz = requireTenant(env.ctx).timezone;
      const { rows } = await sql<{
        id: string;
        group_id: string;
        subject_id: string;
        subject: string;
        title: string;
        due_on: string;
        submitted: string;
        late: string;
        graded: string;
      }>`
        select a.id, a.group_id, a.subject_id, sub.name as subject, a.title,
               to_char(a.due_at at time zone ${tz}, 'YYYY-MM-DD') as due_on,
               count(x.id) as submitted, count(x.id) filter (where x.late) as late,
               count(x.id) filter (where x.status = 'graded') as graded
          from app.assignment a join app.subject sub on sub.id = a.subject_id
          left join app.assignment_submission x on x.assignment_id = a.id
         where a.status = 'published' and (a.due_at at time zone ${tz})::date between ${r.from} and ${r.to}
         group by a.id, sub.name order by a.due_at limit 2000`.execute(env.trx);
      // Visibility per assignment: the subject in the section, as the LMS screens check it.
      const scoped = p.groupId && env.tree.get(p.groupId) ? env.tree.descendants(p.groupId) : null;
      const shown = rows.filter(
        (a) =>
          env.tree.get(a.group_id) &&
          (!scoped || scoped.includes(a.group_id)) &&
          env.authz.can(env.ctx, 'lms.view', {
            ...env.tree.target(a.group_id),
            subjectId: a.subject_id,
            studentId: NO_STUDENT,
          }),
      );
      const counts = shown.length
        ? await sql<{ group_id: string; n: string }>`
            select group_id, count(*) as n from app.student where status = 'active'
             group by group_id`.execute(env.trx)
        : { rows: [] };
      const strength = (g: string) =>
        env.tree
          .descendants(g)
          .reduce((s, id) => s + Number(counts.rows.find((c) => c.group_id === id)?.n ?? 0), 0);
      return {
        subtitle: `Due ${r.from} to ${r.to}${scopeLabel(env, p)}`,
        numeric: [4, 5, 6, 7, 8, 9],
        rows: [
          [
            'Class',
            'Subject',
            'Assignment',
            'Due',
            'Students',
            'Submitted',
            'Late',
            'Not submitted',
            'Graded',
            'Completion %',
          ],
          ...shown.map((a) => {
            const n = strength(a.group_id);
            const sub = Number(a.submitted);
            return [
              env.tree.displayName(a.group_id),
              a.subject,
              a.title,
              a.due_on,
              n,
              sub,
              Number(a.late),
              Math.max(0, n - sub),
              Number(a.graded),
              pct(sub, n),
            ];
          }),
        ],
      };
    },
  },
  {
    key: 'service_tasks',
    title: 'Service tasks',
    description: 'Facility tasks raised in the period, with status, assignee and time to finish.',
    permission: 'service_tasks.manage',
    params: ['period', 'branchId'],
    async run(env, p) {
      const r = resolvePeriod(p, env.today);
      const tz = requireTenant(env.ctx).timezone;
      const branches = await branchesFor(env, this.permission, p.branchId);
      const ids = branches.map((b) => b.id);
      const { rows } = await sql<{
        branch_id: string;
        title: string;
        category: string;
        location: string | null;
        priority: string;
        status: string;
        assignee: string | null;
        raised: string;
        done: string | null;
        hours: string | null;
      }>`
        select t.branch_id, t.title, t.category, t.location, t.priority, t.status, s.full_name as assignee,
               to_char(t.created_at at time zone ${tz}, 'YYYY-MM-DD HH24:MI') as raised,
               to_char(t.done_at at time zone ${tz}, 'YYYY-MM-DD HH24:MI') as done,
               round(extract(epoch from (t.done_at - t.created_at)) / 3600.0, 1)::text as hours
          from app.service_task t left join app.staff s on s.membership_id = t.assignee_membership_id
         where t.branch_id = any(${ids.length ? ids : [NONE]}::uuid[])
           and (t.created_at at time zone ${tz})::date between ${r.from} and ${r.to}
         order by t.created_at limit 5000`.execute(env.trx);
      const name = (id: string) => branches.find((b) => b.id === id)?.name ?? '';
      return {
        subtitle: `Raised ${r.from} to ${r.to}`,
        numeric: [9],
        rows: [
          [
            'Branch',
            'Task',
            'Category',
            'Place',
            'Priority',
            'Status',
            'Assigned to',
            'Raised',
            'Done',
            'Hours to finish',
          ],
          ...rows.map((t) => [
            name(t.branch_id),
            t.title,
            t.category,
            t.location,
            t.priority,
            t.status.replace('_', ' '),
            t.assignee,
            t.raised,
            t.done,
            t.hours,
          ]),
        ],
      };
    },
  },
  {
    key: 'visitor_log',
    title: 'Visitor log',
    description: 'Visitors checked in during the period.',
    permission: 'visitors.manage',
    params: ['period', 'branchId'],
    async run(env, p) {
      const r = resolvePeriod(p, env.today);
      const tz = requireTenant(env.ctx).timezone;
      const branches = await branchesFor(env, this.permission, p.branchId);
      const ids = branches.map((b) => b.id);
      const { rows } = await sql<{
        branch_id: string;
        name: string;
        phone: string | null;
        purpose: string;
        host: string | null;
        student: string | null;
        badge_no: string | null;
        checked_in: string;
        checked_out: string | null;
      }>`
        select v.branch_id, v.name, v.phone, v.purpose, coalesce(s.full_name, v.host_text) as host,
               st.full_name as student, v.badge_no,
               to_char(v.checked_in_at at time zone ${tz}, 'YYYY-MM-DD HH24:MI') as checked_in,
               to_char(v.checked_out_at at time zone ${tz}, 'HH24:MI') as checked_out
          from app.visitor v
          left join app.staff s on s.id = v.host_staff_id
          left join app.student st on st.id = v.student_id
         where v.branch_id = any(${ids.length ? ids : [NONE]}::uuid[])
           and (v.checked_in_at at time zone ${tz})::date between ${r.from} and ${r.to}
         order by v.checked_in_at limit 10000`.execute(env.trx);
      const name = (id: string) => branches.find((b) => b.id === id)?.name ?? '';
      return {
        subtitle: `${r.from} to ${r.to}`,
        numeric: [],
        rows: [
          ['Branch', 'Name', 'Phone', 'Purpose', 'To see', 'Student', 'Badge', 'In', 'Out'],
          ...rows.map((v) => [
            name(v.branch_id),
            v.name,
            v.phone,
            v.purpose,
            v.host,
            v.student,
            v.badge_no,
            v.checked_in,
            v.checked_out,
          ]),
        ],
      };
    },
  },
];

export const reportByKey = (key: string) => REPORTS.find((r) => r.key === key);

export const todayIn = (ctx: RequestContext) => localDate(new Date(), requireTenant(ctx).timezone);
