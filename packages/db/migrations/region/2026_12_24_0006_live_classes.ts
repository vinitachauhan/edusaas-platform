import { sql, type Kysely } from 'kysely';

/**
 * Phase 10 in each region (ADR 0012):
 *   - live class settings, live sessions tied to a timetable slot and date
 *   - presence intervals (auto-attendance), quality samples
 *   - whiteboard events and class chat
 *   - recorded media tracks through encode, QC, packaging and retention
 *   - the 'live' attendance source, two notification kinds
 * Every table is tenant-scoped with forced RLS and composite (tenant_id, id) keys.
 * A raw file can only be recorded as deleted once QC has passed (a check constraint).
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
];
const KINDS_AFTER = [...KINDS_BEFORE, 'recording_expiring', 'recording_failed'];
const list = (xs: string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));

/**
 * Tables read by the security-definer "which tenants have work" functions. Those run as
 * the owner role, which has no BYPASSRLS, and every tenant table forces RLS: without a
 * policy for the owner they saw no rows at all (the notification, data-job, fee and
 * communication sweepers of earlier phases included). The policy lets only the owner
 * role read; the application role stays bound to one tenant.
 */
const DEFINER_READS = [
  'data_job',
  'notification',
  'fee_setting',
  'gateway_account',
  'fee_invoice',
  'conversation',
  'ptm_slot',
  'report_schedule',
  'stored_file',
  'visitor',
  'live_session',
  'media_track',
];

const TABLES = [
  'live_setting',
  'live_session',
  'live_presence',
  'live_quality',
  'board_event',
  'live_chat',
  'media_track',
];

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table app.live_setting (
      tenant_id uuid primary key references app.tenant (tenant_id) on delete cascade,
      auto_attendance boolean not null default true,
      min_presence_percent int not null default 50 check (min_presence_percent between 10 and 100),
      late_after_minutes int not null default 10 check (late_after_minutes between 0 and 120),
      record_by_default boolean not null default true,
      audio_kbps int not null default 40 check (audio_kbps between 32 and 48),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.live_session (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      slot_id uuid,
      subject_id uuid,
      staff_id uuid,
      on_date date not null,
      scheduled_start timestamptz not null,
      scheduled_end timestamptz not null,
      status text not null default 'live' check (status in ('live', 'ended')),
      recording boolean not null default false,
      recording_note text check (recording_note in ('off', 'no_feature', 'storage_full')),
      started_at timestamptz not null default now(),
      started_by_user_id uuid not null,
      ended_at timestamptz,
      ended_by_user_id uuid,
      end_reason text check (end_reason in ('host', 'room_finished', 'timeout')),
      attendance_status text not null default 'pending'
        check (attendance_status in ('pending', 'applied', 'skipped_locked', 'off', 'failed')),
      attendance_session_id uuid,
      delete_at timestamptz,
      warned_at timestamptz,
      tier text not null default 'hot' check (tier in ('hot', 'infrequent')),
      media_deleted_at timestamptz,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, slot_id, on_date),
      check ((status = 'ended') = (ended_at is not null)),
      check (scheduled_end > scheduled_start),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, slot_id) references app.timetable_slot (tenant_id, id) on delete set null (slot_id),
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id) on delete set null (subject_id),
      foreign key (tenant_id, staff_id) references app.staff (tenant_id, id) on delete set null (staff_id),
      foreign key (tenant_id, attendance_session_id) references app.attendance_session (tenant_id, id)
        on delete set null (attendance_session_id)
    )`);
  await run(
    sql`create index live_session_day_idx on app.live_session (tenant_id, on_date, status)`,
  );
  await run(
    sql`create index live_session_group_idx on app.live_session (tenant_id, group_id, started_at desc)`,
  );

  // One row per stay in the room; an open row (left_at null) means still connected.
  await run(sql`
    create table app.live_presence (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      membership_id uuid not null,
      student_id uuid,
      role text not null check (role in ('host', 'student', 'staff')),
      joined_at timestamptz not null default now(),
      left_at timestamptz,
      unique (tenant_id, id),
      check (left_at is null or left_at >= joined_at),
      foreign key (tenant_id, session_id) references app.live_session (tenant_id, id) on delete cascade,
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade
    )`);
  await run(
    sql`create index live_presence_session_idx on app.live_presence (tenant_id, session_id, membership_id)`,
  );
  await run(sql`create unique index live_presence_open_idx
    on app.live_presence (tenant_id, session_id, membership_id) where left_at is null`);

  await run(sql`
    create table app.live_quality (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      membership_id uuid not null,
      at timestamptz not null default now(),
      join_ms int check (join_ms between 0 and 600000),
      packet_loss_pct real check (packet_loss_pct between 0 and 100),
      bitrate_kbps int check (bitrate_kbps between 0 and 100000),
      rtt_ms int check (rtt_ms between 0 and 60000),
      jitter_ms int check (jitter_ms between 0 and 60000),
      unique (tenant_id, id),
      foreign key (tenant_id, session_id) references app.live_session (tenant_id, id) on delete cascade,
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index live_quality_session_idx on app.live_quality (tenant_id, session_id)`);
  await run(sql`create index live_quality_at_idx on app.live_quality (tenant_id, at)`);

  // Whiteboard events by sequence number: a retried batch writes nothing twice.
  await run(sql`
    create table app.board_event (
      tenant_id uuid not null,
      session_id uuid not null,
      seq int not null check (seq >= 0),
      t_ms int not null check (t_ms >= 0),
      kind text not null check (kind in ('stroke', 'erase', 'clear', 'page')),
      data jsonb not null,
      bytes int not null check (bytes > 0),
      created_at timestamptz not null default now(),
      primary key (tenant_id, session_id, seq),
      foreign key (tenant_id, session_id) references app.live_session (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.live_chat (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      membership_id uuid,
      author_name text not null check (length(author_name) between 1 and 200),
      body text not null check (length(body) between 1 and 500),
      t_ms int not null check (t_ms >= 0),
      hidden boolean not null default false,
      sent_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, session_id) references app.live_session (tenant_id, id) on delete cascade,
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete set null (membership_id)
    )`);
  await run(
    sql`create index live_chat_session_idx on app.live_chat (tenant_id, session_id, sent_at)`,
  );

  // One row per egress segment. Rows are kept after deletion (status 'deleted') as history.
  await run(sql`
    create table app.media_track (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      session_id uuid not null,
      kind text not null check (kind in ('board', 'camera', 'audio')),
      source text not null check (source in ('screen', 'whiteboard', 'board_camera', 'camera', 'microphone')),
      track_sid text not null check (length(track_sid) <= 100),
      egress_id text check (length(egress_id) <= 100),
      offset_ms int not null default 0 check (offset_ms >= 0),
      status text not null default 'recording' check (status in (
        'recording', 'raw_ready', 'encoding', 'qc', 'packaging', 'ready', 'qc_failed', 'failed', 'deleted')),
      raw_key text,
      raw_bytes bigint check (raw_bytes >= 0),
      raw_duration_ms int check (raw_duration_ms >= 0),
      raw_deleted_at timestamptz,
      encoded_key text,
      encoded_bytes bigint check (encoded_bytes >= 0),
      encoded_duration_ms int check (encoded_duration_ms >= 0),
      codec text check (length(codec) <= 40),
      qc_status text not null default 'pending' check (qc_status in ('pending', 'passed', 'failed')),
      qc_vmaf real,
      qc_sharpness real,
      qc_reasons text[] not null default '{}',
      attempts int not null default 0 check (attempts >= 0),
      error text check (length(error) <= 1000),
      alerted_at timestamptz,
      claimed_at timestamptz,
      claimed_by text check (length(claimed_by) <= 100),
      started_at timestamptz not null default now(),
      ended_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      -- Section 4.7: the raw recording goes only after the encoded track passed QC.
      constraint media_track_raw_after_qc check (raw_deleted_at is null or qc_status = 'passed'),
      check (status <> 'ready' or qc_status = 'passed'),
      check ((kind = 'audio') = (source = 'microphone')),
      foreign key (tenant_id, session_id) references app.live_session (tenant_id, id) on delete cascade
    )`);
  await run(sql`create index media_track_session_idx on app.media_track (tenant_id, session_id)`);
  await run(sql`create index media_track_work_idx on app.media_track (status, updated_at)
    where status in ('raw_ready', 'encoding', 'qc', 'packaging')`);
  await run(sql`create unique index media_track_egress_idx on app.media_track (egress_id)
    where egress_id is not null`);

  for (const t of TABLES) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }
  // Track rows are history: the application marks them deleted, never removes them.
  await run(sql`revoke delete, truncate on app.media_track from edusaas_app`);

  // ---------------------------------------------------------------- other tables
  await run(sql`alter table app.attendance_record drop constraint attendance_record_source_check`);
  await run(sql`alter table app.attendance_record add constraint attendance_record_source_check
    check (source in ('manual', 'scan', 'offline', 'approved_change', 'live'))`);

  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_AFTER)}))`);

  // ---------------------------------------------------------------- lookups for system work
  // The room name is the session id: webhooks find the tenant from it.
  await run(sql`
    create function app.live_session_tenant(p_session uuid)
    returns uuid
    language sql stable security definer set search_path = pg_catalog, app as $$
      select tenant_id from app.live_session where id = p_session
    $$`);
  // Media worker: tenants with tracks to encode, check or package.
  await run(sql`
    create function app.media_work_tenants()
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select distinct tenant_id from app.media_track
      where status in ('raw_ready', 'encoding', 'qc', 'packaging')
         or (raw_deleted_at is not null and raw_key is not null)
    $$`);
  // Live clock: classes to time out; recordings to alert on, move, warn about or delete.
  await run(sql`
    create function app.live_tick_tenants()
    returns table (tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select distinct tenant_id from app.live_session
      where status = 'live'
         or (recording and media_deleted_at is null)
    $$`);
  for (const t of DEFINER_READS) {
    await run(
      sql`create policy definer_lookup on ${sql.raw(`app.${t}`)} for select to current_user using (true)`,
    );
  }
  for (const f of ['live_session_tenant(uuid)', 'media_work_tenants()', 'live_tick_tenants()']) {
    await run(sql`revoke execute on function ${sql.raw(`app.${f}`)} from public`);
    await run(sql`grant execute on function ${sql.raw(`app.${f}`)} to edusaas_app`);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  for (const t of DEFINER_READS) {
    await run(sql`drop policy definer_lookup on ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.live_tick_tenants()`);
  await run(sql`drop function app.media_work_tenants()`);
  await run(sql`drop function app.live_session_tenant(uuid)`);
  await run(sql`delete from app.notification where kind not in (${list(KINDS_BEFORE)})`);
  await run(sql`alter table app.notification drop constraint notification_kind_check`);
  await run(sql`alter table app.notification add constraint notification_kind_check
    check (kind in (${list(KINDS_BEFORE)}))`);
  await run(sql`update app.attendance_record set source = 'manual' where source = 'live'`);
  await run(sql`alter table app.attendance_record drop constraint attendance_record_source_check`);
  await run(sql`alter table app.attendance_record add constraint attendance_record_source_check
    check (source in ('manual', 'scan', 'offline', 'approved_change'))`);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
}
