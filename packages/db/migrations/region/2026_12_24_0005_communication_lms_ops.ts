import { sql, type Kysely } from 'kysely';

/**
 * Phase 9 in each region (ADR 0011):
 *   - communication settings, office hours, notices and class posts with read receipts,
 *     class feeds, teacher-parent conversations and messages, push subscriptions
 *   - SMS and WhatsApp credit balances (never negative) and their transactions
 *   - the calendar, PTM teachers and slots
 *   - assignments, submissions and study material
 *   - one table for Phase 9 files (counted towards storage)
 *   - service tasks with their history, the visitor log, operations settings
 *   - report schedules and runs
 *   - new notification kinds, the push and WhatsApp channels, the no_credit status
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
const AUDIENCE = sql.raw(`check (audience <@ '{staff,students,parents}'::text[])`);
const CHANNELS_ALL = `'{in_app,push,email,sms,whatsapp}'::text[]`;

const KINDS_BEFORE = ['attendance_alert', 'attendance_corrected', 'fee_reminder', 'fee_receipt'];
const KINDS_AFTER = [
  ...KINDS_BEFORE,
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
];
const list = (xs: string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- settings
  await run(sql`
    create table app.comms_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      office_hours_mode text not null default 'hold' check (office_hours_mode in ('hold', 'block')),
      office_hours jsonb not null default '[]',
      credit_warning_level int not null default 100 check (credit_warning_level between 0 and 1000000),
      sms_sender_id text check (sms_sender_id ~ '^[A-Za-z0-9]{3,11}$'),
      dlt_entity_id text check (dlt_entity_id ~ '^[0-9]{6,30}$'),
      sms_templates jsonb not null default '{}',
      whatsapp_templates jsonb not null default '{}',
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.office_hours (
      tenant_id uuid not null,
      membership_id uuid not null,
      windows jsonb not null default '[]',
      updated_at timestamptz not null default now(),
      primary key (tenant_id, membership_id),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- files
  await run(sql`
    create table app.stored_file (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      purpose text not null
        check (purpose in ('notice', 'assignment', 'submission', 'material', 'task', 'visitor')),
      file_key text not null,
      filename text not null check (length(filename) between 1 and 200),
      content_type text not null,
      size_bytes bigint not null check (size_bytes > 0),
      owner_id uuid,
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      attached_at timestamptz,
      unique (tenant_id, id)
    )`);
  await run(sql`create index stored_file_owner_idx on app.stored_file (tenant_id, owner_id)`);
  await run(
    sql`create index stored_file_unattached_idx on app.stored_file (created_at) where owner_id is null`,
  );

  // ---------------------------------------------------------------- notices and posts
  await run(sql`
    create table app.notice (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null default 'notice' check (kind in ('notice', 'post')),
      branch_id uuid,
      group_id uuid,
      audience text[] not null default '{}' ${AUDIENCE},
      title text check (length(title) between 1 and 200),
      body text not null check (length(body) between 1 and 5000),
      file_id uuid,
      pinned boolean not null default false,
      channels text[] not null default '{in_app}' check (channels <@ ${sql.raw(CHANNELS_ALL)}),
      status text not null default 'published' check (status in ('published', 'withdrawn', 'hidden')),
      recipients int not null default 0,
      author_membership_id uuid,
      author_user_id uuid not null,
      author_name text not null,
      published_at timestamptz not null default now(),
      withdrawn_at timestamptz,
      withdrawn_by_user_id uuid,
      hidden_reason text check (length(hidden_reason) <= 300),
      unique (tenant_id, id),
      check (kind = 'notice' or (group_id is not null and length(body) <= 1000)),
      check (kind = 'post' or title is not null),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, file_id) references app.stored_file (tenant_id, id) on delete set null (file_id),
      foreign key (tenant_id, author_membership_id) references app.membership (tenant_id, id) on delete set null (author_membership_id)
    )`);
  await run(
    sql`create index notice_feed_idx on app.notice (tenant_id, kind, status, published_at desc)`,
  );

  await run(sql`
    create table app.notice_read (
      tenant_id uuid not null,
      notice_id uuid not null,
      membership_id uuid not null,
      read_at timestamptz not null default now(),
      primary key (tenant_id, notice_id, membership_id),
      foreign key (tenant_id, notice_id) references app.notice (tenant_id, id) on delete cascade,
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.class_feed (
      tenant_id uuid not null,
      group_id uuid not null,
      enabled_by_user_id uuid not null,
      enabled_at timestamptz not null default now(),
      primary key (tenant_id, group_id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- chat
  await run(sql`
    create table app.conversation (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      student_id uuid not null,
      staff_membership_id uuid not null,
      guardian_id uuid not null,
      guardian_membership_id uuid not null,
      status text not null default 'open' check (status in ('open', 'closed')),
      closed_by_user_id uuid,
      closed_reason text check (length(closed_reason) <= 300),
      last_message_at timestamptz,
      staff_read_at timestamptz,
      guardian_read_at timestamptz,
      staff_notified_at timestamptz,
      guardian_notified_at timestamptz,
      staff_notify_due_at timestamptz,
      reported boolean not null default false,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, staff_membership_id, guardian_id, student_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, guardian_id) references app.guardian (tenant_id, id) on delete cascade,
      foreign key (tenant_id, guardian_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index conversation_staff_idx on app.conversation (tenant_id, staff_membership_id, last_message_at desc)`,
  );
  await run(
    sql`create index conversation_guardian_idx on app.conversation (tenant_id, guardian_membership_id, last_message_at desc)`,
  );
  await run(
    sql`create index conversation_due_idx on app.conversation (staff_notify_due_at) where staff_notify_due_at is not null`,
  );

  await run(sql`
    create table app.chat_message (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      conversation_id uuid not null,
      sender_membership_id uuid not null,
      sender_side text not null check (sender_side in ('staff', 'guardian')),
      body text not null check (length(body) between 1 and 2000),
      after_hours boolean not null default false,
      created_at timestamptz not null default clock_timestamp(),
      reported_at timestamptz,
      reported_by_user_id uuid,
      report_reason text check (length(report_reason) <= 300),
      hidden_at timestamptz,
      hidden_by_user_id uuid,
      hidden_reason text check (length(hidden_reason) <= 300),
      unique (tenant_id, id),
      foreign key (tenant_id, conversation_id) references app.conversation (tenant_id, id) on delete cascade,
      foreign key (tenant_id, sender_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index chat_message_conv_idx on app.chat_message (tenant_id, conversation_id, created_at)`,
  );

  await run(sql`
    create table app.push_subscription (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      membership_id uuid not null,
      endpoint text not null check (endpoint ~ '^https://' and length(endpoint) <= 1000),
      p256dh text not null check (length(p256dh) between 40 and 200),
      auth text not null check (length(auth) between 10 and 100),
      user_agent text check (length(user_agent) <= 300),
      created_at timestamptz not null default now(),
      last_success_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, endpoint),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index push_subscription_member_idx on app.push_subscription (tenant_id, membership_id)`,
  );

  // ---------------------------------------------------------------- credits
  await run(sql`
    create table app.message_credit (
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      channel text not null check (channel in ('sms', 'whatsapp')),
      balance bigint not null default 0 check (balance >= 0),
      warned_on date,
      updated_at timestamptz not null default now(),
      primary key (tenant_id, channel)
    )`);

  await run(sql`
    create table app.credit_txn (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      channel text not null check (channel in ('sms', 'whatsapp')),
      delta bigint not null check (delta <> 0),
      balance_after bigint not null check (balance_after >= 0),
      reason text not null check (reason in ('purchase', 'grant', 'send', 'refund', 'adjustment')),
      ref text check (length(ref) <= 200),
      note text check (length(note) <= 500),
      notification_id uuid,
      created_at timestamptz not null default clock_timestamp(),
      unique (tenant_id, id)
    )`);
  await run(sql`create index credit_txn_tenant_idx on app.credit_txn (tenant_id, created_at desc)`);
  // A purchase or grant is added once, however many times it is pushed.
  await run(sql`create unique index credit_txn_ref_idx on app.credit_txn (tenant_id, channel, ref)
    where reason in ('purchase', 'grant')`);

  // ---------------------------------------------------------------- calendar and PTM
  await run(sql`
    create table app.calendar_event (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null default 'event' check (kind in ('event', 'exam', 'ptm', 'holiday', 'other')),
      title text not null check (length(title) between 1 and 200),
      description text check (length(description) <= 5000),
      location text check (length(location) <= 200),
      branch_id uuid,
      group_id uuid,
      audience text[] not null default '{}' ${AUDIENCE},
      starts_at timestamptz not null,
      ends_at timestamptz not null,
      all_day boolean not null default false,
      slot_minutes int check (slot_minutes between 5 and 120),
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      cancelled_at timestamptz,
      unique (tenant_id, id),
      check (ends_at > starts_at),
      check ((kind = 'ptm') = (slot_minutes is not null)),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index calendar_event_time_idx on app.calendar_event (tenant_id, starts_at)`);

  await run(sql`
    create table app.ptm_slot (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      event_id uuid not null,
      staff_membership_id uuid not null,
      starts_at timestamptz not null,
      ends_at timestamptz not null,
      student_id uuid,
      booked_by_membership_id uuid,
      booked_at timestamptz,
      reminded_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, event_id, staff_membership_id, starts_at),
      unique (tenant_id, event_id, staff_membership_id, student_id),
      check ((student_id is null) = (booked_by_membership_id is null)),
      foreign key (tenant_id, event_id) references app.calendar_event (tenant_id, id) on delete cascade,
      foreign key (tenant_id, staff_membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, booked_by_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index ptm_slot_event_idx on app.ptm_slot (tenant_id, event_id, starts_at)`);

  // ---------------------------------------------------------------- learning
  await run(sql`
    create table app.assignment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      subject_id uuid not null,
      title text not null check (length(title) between 1 and 200),
      instructions text check (length(instructions) <= 10000),
      file_id uuid,
      due_at timestamptz not null,
      max_marks numeric(6,2) check (max_marks > 0),
      allow_late boolean not null default false,
      status text not null default 'draft' check (status in ('draft', 'published')),
      created_by_user_id uuid not null,
      author_name text not null,
      published_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id),
      foreign key (tenant_id, file_id) references app.stored_file (tenant_id, id) on delete set null (file_id)
    )`);
  await run(sql`create index assignment_group_idx on app.assignment (tenant_id, group_id, due_at)`);

  await run(sql`
    create table app.assignment_submission (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      assignment_id uuid not null,
      student_id uuid not null,
      body text check (length(body) <= 10000),
      file_id uuid,
      submitted_at timestamptz not null default now(),
      late boolean not null default false,
      status text not null default 'submitted' check (status in ('submitted', 'returned', 'graded')),
      marks numeric(6,2) check (marks >= 0),
      feedback text check (length(feedback) <= 2000),
      graded_by_user_id uuid,
      graded_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, assignment_id, student_id),
      check (body is not null or file_id is not null),
      foreign key (tenant_id, assignment_id) references app.assignment (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, file_id) references app.stored_file (tenant_id, id) on delete set null (file_id)
    )`);
  await run(
    sql`create index submission_status_idx on app.assignment_submission (tenant_id, assignment_id, status)`,
  );

  await run(sql`
    create table app.material (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid,
      subject_id uuid not null,
      title text not null check (length(title) between 1 and 200),
      description text check (length(description) <= 2000),
      kind text not null check (kind in ('file', 'link')),
      file_id uuid,
      url text check (url ~ '^https://' and length(url) <= 2000),
      created_by_user_id uuid not null,
      author_name text not null,
      created_at timestamptz not null default now(),
      archived_at timestamptz,
      unique (tenant_id, id),
      check ((kind = 'file') = (file_id is not null)),
      check ((kind = 'link') = (url is not null)),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id),
      foreign key (tenant_id, file_id) references app.stored_file (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index material_subject_idx on app.material (tenant_id, subject_id)`);

  // ---------------------------------------------------------------- operations
  await run(sql`
    create table app.ops_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      task_photo_required boolean not null default true,
      visitor_retention_days int not null default 365 check (visitor_retention_days between 30 and 3650),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.service_task (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      title text not null check (length(title) between 1 and 200),
      description text check (length(description) <= 2000),
      category text not null default 'repair'
        check (category in ('repair', 'cleaning', 'electrical', 'plumbing', 'it', 'other')),
      location text check (length(location) <= 200),
      priority text not null default 'normal' check (priority in ('low', 'normal', 'high', 'urgent')),
      status text not null default 'open' check (status in ('open', 'in_progress', 'done', 'cancelled')),
      assignee_membership_id uuid,
      raised_by_user_id uuid not null,
      due_on date,
      done_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, assignee_membership_id) references app.membership (tenant_id, id) on delete set null (assignee_membership_id)
    )`);
  await run(sql`create index service_task_status_idx on app.service_task (tenant_id, status)`);
  await run(
    sql`create index service_task_assignee_idx on app.service_task (tenant_id, assignee_membership_id)`,
  );

  await run(sql`
    create table app.service_task_event (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      task_id uuid not null,
      kind text not null
        check (kind in ('created', 'assigned', 'started', 'done', 'reopened', 'cancelled', 'note')),
      note text check (length(note) <= 2000),
      file_ids uuid[] not null default '{}',
      actor_user_id uuid not null,
      actor_name text not null,
      created_at timestamptz not null default clock_timestamp(),
      unique (tenant_id, id),
      foreign key (tenant_id, task_id) references app.service_task (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index service_task_event_idx on app.service_task_event (tenant_id, task_id, created_at)`,
  );

  await run(sql`
    create table app.visitor (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null check (length(name) between 1 and 200),
      phone text check (length(phone) <= 40),
      purpose text not null check (length(purpose) between 1 and 300),
      host_staff_id uuid,
      host_text text check (length(host_text) <= 200),
      student_id uuid,
      id_proof text check (length(id_proof) <= 120),
      badge_no text check (length(badge_no) <= 40),
      photo_file_id uuid,
      note text check (length(note) <= 500),
      checked_in_at timestamptz not null default now(),
      checked_out_at timestamptz,
      checked_in_by_user_id uuid not null,
      checked_out_by_user_id uuid,
      unique (tenant_id, id),
      check (checked_out_at is null or checked_out_at >= checked_in_at),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, host_staff_id) references app.staff (tenant_id, id) on delete set null (host_staff_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete set null (student_id),
      foreign key (tenant_id, photo_file_id) references app.stored_file (tenant_id, id) on delete set null (photo_file_id)
    )`);
  await run(sql`create index visitor_day_idx on app.visitor (tenant_id, branch_id, checked_in_at)`);

  // ---------------------------------------------------------------- reports
  await run(sql`
    create table app.report_schedule (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      report_key text not null check (report_key ~ '^[a-z][a-z_]{1,40}$'),
      params jsonb not null default '{}',
      format text not null check (format in ('pdf', 'xlsx', 'csv')),
      frequency text not null check (frequency in ('daily', 'weekly', 'monthly')),
      weekday int check (weekday between 1 and 7),
      month_day int check (month_day between 1 and 28),
      hour int not null check (hour between 0 and 23),
      recipients uuid[] not null check (cardinality(recipients) between 1 and 20),
      owner_membership_id uuid not null,
      owner_user_id uuid not null,
      status text not null default 'active' check (status in ('active', 'paused')),
      paused_reason text check (length(paused_reason) <= 300),
      next_run_at timestamptz not null,
      last_run_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check ((frequency = 'weekly') = (weekday is not null)),
      check ((frequency = 'monthly') = (month_day is not null)),
      foreign key (tenant_id, owner_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index report_schedule_due_idx on app.report_schedule (next_run_at) where status = 'active'`,
  );

  await run(sql`
    create table app.report_run (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      schedule_id uuid not null,
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      status text not null check (status in ('sent', 'failed', 'paused')),
      rows int,
      recipients int,
      error text check (length(error) <= 500),
      unique (tenant_id, id),
      foreign key (tenant_id, schedule_id) references app.report_schedule (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index report_run_schedule_idx on app.report_run (tenant_id, schedule_id, started_at desc)`,
  );

  for (const t of [
    'comms_setting',
    'office_hours',
    'stored_file',
    'notice',
    'notice_read',
    'class_feed',
    'conversation',
    'chat_message',
    'push_subscription',
    'message_credit',
    'credit_txn',
    'calendar_event',
    'ptm_slot',
    'assignment',
    'assignment_submission',
    'material',
    'ops_setting',
    'service_task',
    'service_task_event',
    'visitor',
    'report_schedule',
    'report_run',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }
  // Credit history is append-only for the application.
  await run(sql`revoke update, delete, truncate on app.credit_txn from edusaas_app`);

  // ---------------------------------------------------------------- notifications
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_AFTER)}))`);
  await run(sql`alter table app.notification drop constraint notification_channel_check`);
  await run(sql`alter table app.notification add constraint notification_channel_check
    check (channel in ('in_app', 'push', 'email', 'sms', 'whatsapp'))`);
  await run(sql`alter table app.notification drop constraint notification_status_check`);
  await run(sql`alter table app.notification add constraint notification_status_check
    check (status in ('queued', 'sent', 'failed', 'skipped', 'no_credit'))`);
  await run(sql`alter table app.notification add column credits_used int not null default 0`);
  await run(sql`alter table app.notification add column link text check (length(link) <= 300)`);

  // Earlier alerts may also go by push and WhatsApp.
  await run(
    sql`alter table app.attendance_setting drop constraint attendance_setting_alert_channels_check`,
  );
  await run(sql`alter table app.attendance_setting add constraint attendance_setting_alert_channels_check
    check (alert_channels <@ ${sql.raw(CHANNELS_ALL)})`);
  await run(sql`alter table app.fee_setting add constraint fee_setting_reminder_channels_check
    check (reminder_channels <@ ${sql.raw(CHANNELS_ALL)})`);

  // Tenants for the communication clock (held chat notifications, PTM reminders,
  // scheduled reports, file and visitor clean-up): ids only.
  await run(sql`
    create function app.comms_tick_tenants()
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select distinct tenant_id from app.conversation where staff_notify_due_at is not null
      union
      select distinct tenant_id from app.ptm_slot where student_id is not null and reminded_at is null
      union
      select distinct tenant_id from app.report_schedule where status = 'active'
      union
      select distinct tenant_id from app.stored_file where owner_id is null
      union
      select distinct tenant_id from app.visitor
    $$`);
  await run(sql`revoke execute on function app.comms_tick_tenants() from public`);
  await run(sql`grant execute on function app.comms_tick_tenants() to edusaas_app`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop function app.comms_tick_tenants()`);
  await run(sql`alter table app.fee_setting drop constraint fee_setting_reminder_channels_check`);
  await run(
    sql`alter table app.attendance_setting drop constraint attendance_setting_alert_channels_check`,
  );
  await run(sql`update app.attendance_setting
    set alert_channels = array(select c from unnest(alert_channels) c where c in ('in_app', 'sms', 'email'))`);
  await run(sql`alter table app.attendance_setting add constraint attendance_setting_alert_channels_check
    check (alert_channels <@ '{in_app,sms,email}'::text[])`);
  await run(sql`delete from app.notification
    where kind not in (${list(KINDS_BEFORE)}) or channel in ('push', 'whatsapp') or status = 'no_credit'`);
  await run(sql`alter table app.notification drop column link`);
  await run(sql`alter table app.notification drop column credits_used`);
  await run(sql`alter table app.notification drop constraint notification_status_check`);
  await run(sql`alter table app.notification add constraint notification_status_check
    check (status in ('queued', 'sent', 'failed', 'skipped'))`);
  await run(sql`alter table app.notification drop constraint notification_channel_check`);
  await run(sql`alter table app.notification add constraint notification_channel_check
    check (channel in ('in_app', 'sms', 'email'))`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_BEFORE)}))`);
  for (const t of [
    'report_run',
    'report_schedule',
    'visitor',
    'service_task_event',
    'service_task',
    'ops_setting',
    'material',
    'assignment_submission',
    'assignment',
    'ptm_slot',
    'calendar_event',
    'credit_txn',
    'message_credit',
    'push_subscription',
    'chat_message',
    'conversation',
    'class_feed',
    'notice_read',
    'notice',
    'stored_file',
    'office_hours',
    'comms_setting',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
}
