import { sql, type Kysely } from 'kysely';

/**
 * Phase 11 in each region (ADR 0013):
 *   - HR settings, shifts (assigned on the staff row) and branch geofences
 *   - staff attendance, one row per staff member per day
 *   - leave types, balances per leave year, leave requests
 *   - pay profiles, dated salary structures (never edited, only superseded)
 *   - payroll runs and payslips, with the money guards in the database:
 *       net = gross - statutory - other deductions, net >= 0;
 *       one live payslip per staff member per month across runs;
 *       a final payslip cannot change or be deleted;
 *       one payout that has not failed per payslip
 *   - basic appraisals; contract categories and expiry on staff documents
 *   - the payroll_compute data job, four notification kinds
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
const KINDS_BEFORE = [
  'attendance_alert',
  'attendance_corrected',
  'fee_reminder',
  'fee_receipt',
  'notice',
  'class_post',
  'chat_message',
  'assignment_published',
  'assignment_graded',
  'assignment_returned',
  'ptm_booked',
  'ptm_reminder',
  'service_task_assigned',
  'credits_low',
  'report_paused',
  'recording_expiring',
  'recording_failed',
];
const KINDS_AFTER = [
  ...KINDS_BEFORE,
  'leave_requested',
  'leave_decided',
  'payslip_ready',
  'cover_needed',
];
const JOBS_BEFORE = [
  'tenant_export',
  'person_export',
  'tenant_deletion',
  'import',
  'results_compute',
  'report_cards',
];
const JOBS_AFTER = [...JOBS_BEFORE, 'payroll_compute'];
const DOCS_BEFORE = [
  'birth_certificate',
  'photo',
  'id_proof',
  'address_proof',
  'previous_marksheet',
  'transfer_certificate',
  'medical',
  'qualification',
  'consent_form',
  'other',
];
const DOCS_AFTER = [...DOCS_BEFORE, 'contract', 'offer_letter', 'experience_letter'];
const list = (xs: string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));

const TABLES = [
  'hr_setting',
  'shift',
  'branch_geofence',
  'leave_type',
  'leave_balance',
  'leave_request',
  // After leave_request: its rows reference a request, so it is dropped first.
  'staff_attendance',
  'pay_profile',
  'salary_structure',
  'payroll_run',
  'payslip',
  'appraisal',
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table app.hr_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      leave_year_start_month int not null check (leave_year_start_month between 1 and 12),
      lates_per_half_day int not null default 0 check (lates_per_half_day between 0 and 31),
      absent_is_lop boolean not null default true,
      updated_at timestamptz not null default now()
    )`);

  // ---------------------------------------------------------------- shifts and geofences
  await run(sql`
    create table app.shift (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      starts_at time not null,
      ends_at time not null,
      grace_minutes int not null default 10 check (grace_minutes between 0 and 240),
      full_day_minutes int check (full_day_minutes between 30 and 1440),
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      check (ends_at > starts_at),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);
  await run(sql`alter table app.staff add column shift_id uuid`);
  await run(sql`alter table app.staff add constraint staff_shift_fk
    foreign key (tenant_id, shift_id) references app.shift (tenant_id, id) on delete set null (shift_id)`);

  await run(sql`
    create table app.branch_geofence (
      branch_id uuid primary key,
      tenant_id uuid not null,
      latitude double precision not null check (latitude between -90 and 90),
      longitude double precision not null check (longitude between -180 and 180),
      radius_m int not null check (radius_m between 20 and 5000),
      mode text not null check (mode in ('off', 'flag', 'require')),
      updated_at timestamptz not null default now(),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- staff attendance
  await run(sql`
    create table app.staff_attendance (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      staff_id uuid not null,
      branch_id uuid not null,
      on_date date not null,
      status text not null check (status in ('present', 'late', 'half_day', 'absent', 'on_leave')),
      source text not null check (source in ('app', 'manual', 'leave', 'device')),
      check_in_at timestamptz,
      check_out_at timestamptz,
      late_minutes int not null default 0 check (late_minutes >= 0),
      worked_minutes int check (worked_minutes >= 0),
      latitude double precision,
      longitude double precision,
      accuracy_m double precision,
      distance_m double precision,
      outside_geofence boolean not null default false,
      leave_request_id uuid,
      note text check (length(note) <= 300),
      marked_by_user_id uuid,
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, staff_id, on_date),
      check (check_out_at is null or check_in_at is not null),
      check (check_out_at is null or check_out_at >= check_in_at),
      check ((source = 'leave') = (status = 'on_leave' and leave_request_id is not null)),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index staff_attendance_day_idx on app.staff_attendance (tenant_id, branch_id, on_date)`,
  );

  // ---------------------------------------------------------------- leave
  await run(sql`
    create table app.leave_type (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      code text not null check (code ~ '^[A-Z][A-Z0-9_]{0,11}$'),
      name text not null check (length(name) between 1 and 80),
      paid boolean not null,
      annual_days numeric(5,1) not null default 0 check (annual_days between 0 and 366),
      carry_forward_max numeric(5,1) not null default 0 check (carry_forward_max between 0 and 366),
      allow_half_day boolean not null default true,
      active boolean not null default true,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, code),
      check (paid or (annual_days = 0 and carry_forward_max = 0))
    )`);

  await run(sql`
    create table app.leave_balance (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      staff_id uuid not null,
      leave_type_id uuid not null,
      year_start date not null,
      granted numeric(5,1) not null check (granted >= 0),
      carried numeric(5,1) not null default 0 check (carried >= 0),
      adjusted numeric(5,1) not null default 0,
      used numeric(5,1) not null default 0 check (used >= 0),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, staff_id, leave_type_id, year_start),
      check (used <= granted + carried + adjusted),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, leave_type_id) references app.leave_type (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.leave_request (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      staff_id uuid not null,
      leave_type_id uuid not null,
      starts_on date not null,
      ends_on date not null,
      half_day boolean not null default false,
      days numeric(5,1) not null check (days > 0),
      reason text check (length(reason) <= 500),
      status text not null default 'pending'
        check (status in ('pending', 'approved', 'rejected', 'cancelled')),
      requested_by_user_id uuid not null,
      decided_by_user_id uuid,
      decided_at timestamptz,
      decision_note text check (length(decision_note) <= 300),
      cancelled_by_user_id uuid,
      cancelled_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (ends_on >= starts_on),
      check (not half_day or ends_on = starts_on),
      check (decided_by_user_id is null or decided_by_user_id <> requested_by_user_id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade,
      foreign key (tenant_id, leave_type_id) references app.leave_type (tenant_id, id)
    )`);
  await run(
    sql`create index leave_request_staff_idx on app.leave_request (tenant_id, staff_id, starts_on)`,
  );
  await run(sql`create index leave_request_pending_idx on app.leave_request (tenant_id, status)
    where status = 'pending'`);
  await run(sql`alter table app.staff_attendance add constraint staff_attendance_leave_fk
    foreign key (tenant_id, leave_request_id) references app.leave_request (tenant_id, id)
    on delete cascade`);

  // ---------------------------------------------------------------- pay
  await run(sql`
    create table app.pay_profile (
      staff_id uuid primary key,
      tenant_id uuid not null,
      country text not null check (country in ('IN', 'US')),
      payee_name text not null check (length(payee_name) between 1 and 200),
      payee_account_enc text,
      payee_account_last4 text check (length(payee_account_last4) <= 4),
      pay_mode text not null default 'bypass' check (pay_mode in ('bypass', 'platform')),
      statutory jsonb not null default '{}',
      updated_by_user_id uuid,
      updated_at timestamptz not null default now(),
      check ((payee_account_enc is null) = (payee_account_last4 is null)),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.salary_structure (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      staff_id uuid not null,
      effective_from date not null,
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      lines jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 40),
      note text check (length(note) <= 300),
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, staff_id, effective_from),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);
  // Versions are history: a change is a new version.
  await run(sql`revoke update, delete, truncate on app.salary_structure from edusaas_app`);

  await run(sql`
    create table app.payroll_run (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid,
      period_start date not null check (extract(day from period_start) = 1),
      currency text not null check (currency ~ '^[A-Z]{3}$'),
      status text not null default 'draft' check (status in
        ('draft', 'computing', 'computed', 'approved', 'paying', 'paid', 'cancelled')),
      job_id uuid,
      provider text,
      staff_count int not null default 0,
      gross_minor bigint not null default 0,
      statutory_minor bigint not null default 0,
      other_deductions_minor bigint not null default 0,
      net_minor bigint not null default 0,
      employer_minor bigint not null default 0,
      exceptions jsonb not null default '[]',
      error text,
      pay_mode text check (pay_mode in ('bypass', 'platform')),
      created_by_user_id uuid not null,
      computed_by_user_id uuid,
      computed_at timestamptz,
      approved_by_user_id uuid,
      approved_at timestamptz,
      paid_by_user_id uuid,
      paid_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (approved_by_user_id is null or approved_by_user_id <> computed_by_user_id),
      check (status not in ('approved', 'paying', 'paid') or approved_by_user_id is not null),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);
  await run(sql`create unique index payroll_run_period_idx on app.payroll_run
    (tenant_id, period_start, coalesce(branch_id, '00000000-0000-0000-0000-000000000000'::uuid))
    where status <> 'cancelled'`);

  await run(sql`
    create table app.payslip (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      run_id uuid not null,
      staff_id uuid not null,
      branch_id uuid not null,
      period_start date not null,
      status text not null default 'draft' check (status in ('draft', 'final', 'void')),
      currency text not null,
      days_in_period int not null check (days_in_period between 28 and 31),
      days_employed numeric(4,1) not null check (days_employed between 0 and 31),
      lop_days numeric(4,1) not null default 0 check (lop_days >= 0),
      payable_days numeric(4,1) not null check (payable_days between 0 and 31),
      lines jsonb not null,
      statutory jsonb not null default '{}',
      gross_minor bigint not null check (gross_minor >= 0),
      statutory_minor bigint not null check (statutory_minor >= 0),
      other_deductions_minor bigint not null check (other_deductions_minor >= 0),
      net_minor bigint not null check (net_minor >= 0),
      employer_minor bigint not null default 0 check (employer_minor >= 0),
      provider text not null,
      provider_ref text,
      published_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, run_id, staff_id),
      check (net_minor = gross_minor - statutory_minor - other_deductions_minor),
      check (payable_days <= days_employed),
      foreign key (tenant_id, run_id) references app.payroll_run (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);
  // Nobody is paid twice for a month, however runs overlap.
  await run(sql`create unique index payslip_once_idx on app.payslip (tenant_id, staff_id, period_start)
    where status <> 'void'`);
  await run(
    sql`create index payslip_staff_idx on app.payslip (tenant_id, staff_id, period_start desc)`,
  );
  // A final payslip is what was paid: its figures never change and it is never removed.
  await run(sql`
    create function app.payslip_guard() returns trigger
    language plpgsql as $$
    begin
      if tg_op = 'DELETE' then
        if old.status = 'final' then
          raise exception 'a final payslip cannot be deleted' using errcode = 'check_violation';
        end if;
        return old;
      end if;
      if old.status = 'final' and (
           new.status is distinct from old.status
        or new.lines is distinct from old.lines
        or new.statutory is distinct from old.statutory
        or new.gross_minor is distinct from old.gross_minor
        or new.statutory_minor is distinct from old.statutory_minor
        or new.other_deductions_minor is distinct from old.other_deductions_minor
        or new.net_minor is distinct from old.net_minor
        or new.employer_minor is distinct from old.employer_minor
        or new.staff_id is distinct from old.staff_id
        or new.period_start is distinct from old.period_start) then
        raise exception 'a final payslip cannot be changed' using errcode = 'check_violation';
      end if;
      return new;
    end $$`);
  await run(sql`create trigger payslip_guard before update or delete on app.payslip
    for each row execute function app.payslip_guard()`);
  await run(sql`revoke truncate on app.payslip from edusaas_app`);

  await run(sql`alter table app.payout add column payslip_id uuid`);
  await run(sql`alter table app.payout add constraint payout_payslip_fk
    foreign key (tenant_id, payslip_id) references app.payslip (tenant_id, id)`);
  await run(sql`alter table app.payout add constraint payout_payslip_salary
    check (payslip_id is null or purpose = 'salary')`);
  await run(sql`create unique index payout_payslip_idx on app.payout (tenant_id, payslip_id)
    where payslip_id is not null and status <> 'failed'`);

  // ---------------------------------------------------------------- appraisals
  await run(sql`
    create table app.appraisal (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      staff_id uuid not null,
      period text not null check (length(period) between 1 and 60),
      reviewer_user_id uuid not null,
      reviewer_name text not null,
      rating int check (rating between 1 and 5),
      strengths text check (length(strengths) <= 4000),
      improvements text check (length(improvements) <= 4000),
      goals text check (length(goals) <= 4000),
      status text not null default 'draft' check (status in ('draft', 'shared', 'acknowledged')),
      shared_at timestamptz,
      acknowledged_at timestamptz,
      staff_comment text check (length(staff_comment) <= 2000),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (status = 'draft' or (shared_at is not null and rating is not null)),
      check ((status = 'acknowledged') = (acknowledged_at is not null)),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index appraisal_staff_idx on app.appraisal (tenant_id, staff_id, created_at desc)`,
  );

  for (const t of TABLES) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // ---------------------------------------------------------------- other tables
  await run(sql`alter table app.document drop constraint document_category_check`);
  await run(sql`alter table app.document add constraint document_category_check
    check (category in (${list(DOCS_AFTER)}))`);
  await run(sql`alter table app.document add column expires_on date`);

  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in (${list(JOBS_AFTER)}))`);

  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_AFTER)}))`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`delete from app.notification where kind not in (${list(KINDS_BEFORE)})`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_BEFORE)}))`);
  await run(sql`delete from app.data_job where kind not in (${list(JOBS_BEFORE)})`);
  await run(sql`alter table app.data_job drop constraint data_job_kind_check`);
  await run(sql`alter table app.data_job add constraint data_job_kind_check
    check (kind in (${list(JOBS_BEFORE)}))`);
  await run(sql`alter table app.document drop column expires_on`);
  await run(
    sql`update app.document set category = 'other' where category not in (${list(DOCS_BEFORE)})`,
  );
  await run(sql`alter table app.document drop constraint document_category_check`);
  await run(sql`alter table app.document add constraint document_category_check
    check (category in (${list(DOCS_BEFORE)}))`);

  await run(sql`drop index app.payout_payslip_idx`);
  await run(sql`alter table app.payout drop constraint payout_payslip_salary`);
  await run(sql`alter table app.payout drop constraint payout_payslip_fk`);
  await run(sql`alter table app.payout drop column payslip_id`);
  await run(sql`alter table app.staff drop constraint staff_shift_fk`);
  await run(sql`alter table app.staff drop column shift_id`);
  await run(sql`drop trigger payslip_guard on app.payslip`);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.payslip_guard()`);
}
