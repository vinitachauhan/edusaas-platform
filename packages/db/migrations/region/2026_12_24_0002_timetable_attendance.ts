import { sql, type Kysely } from 'kysely';

/**
 * Phase 6 in each region (ADR 0008):
 *   - timetable slots and substitutions
 *   - attendance settings, sessions, records, post-lock change requests
 *   - offline sync operation log (idempotent replays)
 *   - class recordings (link or upload)
 *   - notifications (absence alerts) and their sweep function
 *   - a per-tenant secret for signed ID-card QR codes
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`alter table app.tenant
    add column scan_secret bytea not null default (uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid()))`);

  // ---------------------------------------------------------------- timetable
  await run(sql`
    create table app.timetable_slot (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      academic_year_id uuid not null,
      group_id uuid not null,
      period_id uuid not null,
      weekday smallint not null check (weekday between 1 and 7),
      subject_id uuid not null,
      staff_id uuid,
      room_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, group_id, academic_year_id, weekday, period_id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, academic_year_id) references app.academic_year (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, period_id) references app.period (tenant_id, id),
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete set null (staff_id),
      foreign key (tenant_id, room_id) references app.room (tenant_id, id) on delete set null (room_id)
    )`);
  await run(
    sql`create index timetable_slot_day_idx on app.timetable_slot (tenant_id, academic_year_id, weekday)`,
  );
  await run(sql`create index timetable_slot_staff_idx on app.timetable_slot (tenant_id, staff_id)`);

  await run(sql`
    create table app.substitution (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      slot_id uuid not null,
      on_date date not null,
      substitute_staff_id uuid,
      cancelled boolean not null default false,
      reason text check (length(reason) <= 300),
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, slot_id, on_date),
      check (cancelled = (substitute_staff_id is null)),
      foreign key (tenant_id, slot_id) references app.timetable_slot (tenant_id, id) on delete cascade,
      foreign key (tenant_id, substitute_staff_id) references app.staff (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index substitution_staff_idx on app.substitution (tenant_id, substitute_staff_id, on_date)`,
  );

  // ---------------------------------------------------------------- attendance
  await run(sql`
    create table app.attendance_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      daily_lock_time time not null default '18:00',
      period_lock_minutes int not null default 120 check (period_lock_minutes between 0 and 10080),
      alert_statuses text[] not null default '{absent}'
        check (alert_statuses <@ '{absent,late,half_day}'::text[]),
      alert_period_absence boolean not null default false,
      alert_channels text[] not null default '{in_app,sms}'
        check (alert_channels <@ '{in_app,sms,email}'::text[]),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.attendance_session (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      on_date date not null,
      kind text not null check (kind in ('daily', 'period')),
      slot_id uuid,
      period_id uuid,
      subject_id uuid,
      staff_id uuid,
      starts_at time,
      ends_at time,
      locks_at timestamptz not null,
      version int not null default 1,
      recording_status text not null default 'none' check (recording_status in ('none', 'pending', 'ready')),
      created_by_user_id uuid,
      updated_by_user_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      -- A daily register has no period; a period register keeps its row if the period is later removed.
      check (kind = 'period' or period_id is null),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, slot_id) references app.timetable_slot (tenant_id, id) on delete set null (slot_id),
      foreign key (tenant_id, period_id) references app.period (tenant_id, id) on delete set null (period_id),
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id) on delete set null (subject_id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete set null (staff_id)
    )`);
  // One register per group and day, and one per group, day and period.
  await run(sql`create unique index attendance_session_daily_idx
    on app.attendance_session (tenant_id, group_id, on_date) where kind = 'daily'`);
  await run(sql`create unique index attendance_session_period_idx
    on app.attendance_session (tenant_id, group_id, on_date, period_id) where kind = 'period'`);
  await run(
    sql`create index attendance_session_date_idx on app.attendance_session (tenant_id, on_date)`,
  );

  await run(sql`
    create table app.attendance_record (
      tenant_id uuid not null,
      session_id uuid not null,
      student_id uuid not null,
      status text not null check (status in ('present', 'absent', 'late', 'half_day', 'excused')),
      note text check (length(note) <= 300),
      source text not null default 'manual' check (source in ('manual', 'scan', 'offline', 'approved_change')),
      changed_in_version int not null,
      marked_by_user_id uuid,
      updated_at timestamptz not null default now(),
      primary key (tenant_id, session_id, student_id),
      foreign key (tenant_id, session_id) references app.attendance_session (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index attendance_record_student_idx on app.attendance_record (tenant_id, student_id)`,
  );

  await run(sql`
    create table app.attendance_change (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      requested_by_user_id uuid,
      reason text not null check (length(reason) between 1 and 500),
      changes jsonb not null check (jsonb_typeof(changes) = 'array'),
      status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
      decided_by_user_id uuid,
      decided_at timestamptz,
      decision_note text check (length(decision_note) <= 500),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, session_id) references app.attendance_session (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index attendance_change_pending_idx on app.attendance_change (tenant_id, status, created_at)`,
  );

  // Offline sync: each device operation is applied once; replays return the stored result.
  await run(sql`
    create table app.attendance_sync_op (
      tenant_id uuid not null,
      op_id uuid not null,
      user_id uuid not null,
      session_id uuid,
      result jsonb not null,
      created_at timestamptz not null default now(),
      primary key (tenant_id, op_id),
      foreign key (tenant_id, session_id) references app.attendance_session (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.recording (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      kind text not null check (kind in ('link', 'upload')),
      url text check (length(url) <= 2000),
      file_key text,
      filename text check (length(filename) <= 200),
      content_type text,
      size_bytes bigint check (size_bytes >= 0),
      created_by_user_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, session_id),
      check ((kind = 'link') = (url is not null)),
      check ((kind = 'upload') = (file_key is not null)),
      foreign key (tenant_id, session_id) references app.attendance_session (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- notifications
  await run(sql`
    create table app.notification (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null check (kind in ('attendance_alert', 'attendance_corrected')),
      channel text not null check (channel in ('in_app', 'sms', 'email')),
      guardian_id uuid,
      membership_id uuid,
      student_id uuid,
      params jsonb not null default '{}',
      dedupe_key text not null check (length(dedupe_key) <= 300),
      status text not null default 'queued' check (status in ('queued', 'sent', 'failed', 'skipped')),
      attempts int not null default 0,
      last_error text check (length(last_error) <= 500),
      created_at timestamptz not null default now(),
      sent_at timestamptz,
      read_at timestamptz,
      unique (tenant_id, id),
      unique (tenant_id, dedupe_key, channel),
      foreign key (tenant_id, guardian_id) references app.guardian (tenant_id, id) on delete cascade,
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index notification_queue_idx on app.notification (status, created_at)
    where status = 'queued'`);
  await run(sql`create index notification_member_idx on app.notification (tenant_id, membership_id, created_at)
    where channel = 'in_app'`);

  for (const t of [
    'timetable_slot',
    'substitution',
    'attendance_setting',
    'attendance_session',
    'attendance_record',
    'attendance_change',
    'attendance_sync_op',
    'recording',
    'notification',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  // The notification sweeper learns which tenants have queued messages: ids only.
  await run(sql`
    create function app.pending_notifications()
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select distinct n.tenant_id from app.notification n
      where n.status = 'queued' and n.attempts < 5
      limit 100
    $$`);
  await run(sql`revoke execute on function app.pending_notifications() from public`);
  await run(sql`grant execute on function app.pending_notifications() to edusaas_app`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop function app.pending_notifications()`);
  for (const t of [
    'notification',
    'recording',
    'attendance_sync_op',
    'attendance_change',
    'attendance_record',
    'attendance_session',
    'attendance_setting',
    'substitution',
    'timetable_slot',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`alter table app.tenant drop column scan_secret`);
}
