import { sql, type Kysely } from 'kysely';

/**
 * Phase 4 in the control plane (ADR 0006): the support desk (tickets, queues, SLA
 * policies, calendars, canned replies, escalations), the knowledge base, announcements,
 * the status page and data requests.
 */
const TABLES = [
  'support_setting',
  'support_calendar',
  'support_holiday',
  'sla_policy',
  'support_queue',
  'ticket',
  'ticket_message',
  'ticket_event',
  'canned_reply',
  'issue_link',
  'kb_article',
  'announcement',
  'announcement_delivery',
  'status_component',
  'status_incident',
  'status_incident_update',
  'data_request',
  'data_request_event',
  'scheduled_job',
] as const;

const PRIORITIES = `'P1', 'P2', 'P3', 'P4'`;
const CATEGORIES = `'how_to', 'account', 'billing', 'configuration', 'data_fix', 'bug', 'other'`;
const STATUSES = `'new', 'open', 'pending_tenant', 'escalated', 'resolved', 'closed'`;
const CHANNELS = `'in_app', 'email', 'whatsapp', 'phone', 'staff'`;

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table platform.support_setting (
      key text primary key,
      value jsonb not null,
      updated_at timestamptz not null default now()
    )`);

  // Weekly support hours in the tenant's timezone, plus holidays (ADR 0006 §4).
  await run(sql`
    create table platform.support_calendar (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
      name text not null check (length(name) between 1 and 100),
      country char(2),
      is_country_default boolean not null default false,
      hours jsonb not null,
      updated_at timestamptz not null default now()
    )`);
  await run(sql`create unique index support_calendar_country_default
    on platform.support_calendar (country) where is_country_default`);
  await run(sql`
    create table platform.support_holiday (
      calendar_key text not null references platform.support_calendar (key) on delete cascade,
      day date not null,
      name text not null check (length(name) between 1 and 100),
      primary key (calendar_key, day)
    )`);

  await run(sql`
    create table platform.sla_policy (
      id uuid primary key default gen_random_uuid(),
      name text not null check (length(name) between 1 and 100),
      plan_key text references platform.plan (key),
      country char(2),
      tenant_id uuid references platform.tenant_directory (tenant_id) on delete cascade,
      calendar_key text references platform.support_calendar (key),
      channels text[] not null default '{in_app,email}',
      first_response_minutes int not null check (first_response_minutes > 0),
      p1_response_minutes int not null check (p1_response_minutes > 0),
      p1_24x7 boolean not null default false,
      resolution_minutes int check (resolution_minutes is null or resolution_minutes > 0),
      updated_at timestamptz not null default now(),
      check (tenant_id is null or (plan_key is null and country is null))
    )`);
  await run(sql`create unique index sla_policy_scope on platform.sla_policy
    (coalesce(plan_key, ''), coalesce(country, ''), coalesce(tenant_id::text, ''))`);

  await run(sql`
    create table platform.support_queue (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
      name text not null check (length(name) between 1 and 100),
      tier text not null check (tier in ('L1', 'L2', 'L3')),
      description text not null default '',
      categories text[] not null default '{}',
      active boolean not null default true,
      sort int not null default 0
    )`);

  await run(sql`
    create table platform.ticket (
      id uuid primary key default gen_random_uuid(),
      number bigint generated always as identity unique,
      tenant_id uuid references platform.tenant_directory (tenant_id) on delete set null,
      region text check (region in ('in', 'us')),
      tenant_name text,
      plan_key text,
      country char(2),
      tenant_timezone text not null default 'Asia/Kolkata',
      requester_person_id uuid,
      requester_user_id uuid,
      requester_name text not null check (length(requester_name) between 1 and 200),
      requester_email text,
      requester_phone text,
      requester_roles text[] not null default '{}',
      channel text not null check (channel in (${sql.raw(CHANNELS)})),
      subject text not null check (length(subject) between 1 and 200),
      category text not null check (category in (${sql.raw(CATEGORIES)})),
      priority text not null default 'P3' check (priority in (${sql.raw(PRIORITIES)})),
      status text not null default 'new' check (status in (${sql.raw(STATUSES)})),
      queue_key text not null references platform.support_queue (key),
      previous_queue_key text references platform.support_queue (key),
      assignee_staff_id uuid references platform.staff (id) on delete set null,
      sla_policy_id uuid references platform.sla_policy (id) on delete set null,
      sla_segment_start timestamptz not null default now(),
      sla_elapsed_minutes int not null default 0,
      sla_paused_at timestamptz,
      first_responded_at timestamptz,
      first_response_due_at timestamptz,
      first_response_breached_at timestamptz,
      resolution_due_at timestamptz,
      resolution_breached_at timestamptz,
      reply_token text not null unique default replace(gen_random_uuid()::text, '-', ''),
      related_ticket_id uuid references platform.ticket (id) on delete set null,
      escalated_at timestamptz,
      resolved_at timestamptz,
      closed_at timestamptz,
      reopened_count int not null default 0,
      csat_score smallint check (csat_score between 1 and 5),
      csat_comment text check (length(csat_comment) <= 2000),
      csat_at timestamptz,
      csat_token_hash text,
      last_requester_message_at timestamptz,
      last_staff_reply_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(sql`create index ticket_queue_idx on platform.ticket (queue_key, status, created_at)`);
  await run(sql`create index ticket_assignee_idx on platform.ticket (assignee_staff_id, status)`);
  await run(sql`create index ticket_tenant_idx on platform.ticket (tenant_id, created_at desc)`);
  await run(
    sql`create index ticket_requester_idx on platform.ticket (requester_user_id, created_at desc)`,
  );
  await run(sql`create index ticket_due_idx on platform.ticket (first_response_due_at)
    where first_responded_at is null and first_response_breached_at is null`);

  await run(sql`
    create table platform.ticket_message (
      id uuid primary key default gen_random_uuid(),
      ticket_id uuid not null references platform.ticket (id) on delete cascade,
      kind text not null check (kind in ('requester', 'reply', 'note')),
      author_staff_id uuid references platform.staff (id) on delete set null,
      author_name text not null,
      body text not null check (length(body) between 1 and 20000),
      channel text not null check (channel in (${sql.raw(CHANNELS)})),
      external_id text,
      attachments jsonb not null default '[]',
      created_at timestamptz not null default now()
    )`);
  await run(
    sql`create index ticket_message_ticket_idx on platform.ticket_message (ticket_id, created_at)`,
  );
  await run(sql`create unique index ticket_message_external_idx on platform.ticket_message (channel, external_id)
    where external_id is not null`);

  await run(sql`
    create table platform.ticket_event (
      id bigint generated always as identity primary key,
      ticket_id uuid not null references platform.ticket (id) on delete cascade,
      kind text not null,
      from_value text,
      to_value text,
      actor_staff_id uuid references platform.staff (id) on delete set null,
      data jsonb not null default '{}',
      at timestamptz not null default now()
    )`);
  await run(sql`create index ticket_event_ticket_idx on platform.ticket_event (ticket_id, id)`);

  await run(sql`
    create table platform.canned_reply (
      id uuid primary key default gen_random_uuid(),
      title text not null check (length(title) between 1 and 120),
      body text not null check (length(body) between 1 and 10000),
      queue_key text references platform.support_queue (key),
      active boolean not null default true,
      updated_by uuid references platform.staff (id) on delete set null,
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.issue_link (
      id uuid primary key default gen_random_uuid(),
      ticket_id uuid not null references platform.ticket (id) on delete cascade,
      tracker text not null check (tracker in ('linear', 'jira', 'simulated')),
      external_id text not null,
      key text not null,
      url text not null,
      title text not null,
      status text not null,
      status_category text not null check (status_category in ('todo', 'in_progress', 'done', 'cancelled')),
      synced_at timestamptz not null default now(),
      created_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now(),
      unique (tracker, external_id)
    )`);

  await run(sql`
    create table platform.kb_article (
      id uuid primary key default gen_random_uuid(),
      slug text not null unique check (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 100),
      title text not null check (length(title) between 1 and 200),
      summary text not null default '' check (length(summary) <= 500),
      body text not null check (length(body) <= 100000),
      category text not null default 'general' check (category ~ '^[a-z][a-z0-9_]{1,40}$'),
      audience text not null default 'tenant' check (audience in ('public', 'tenant', 'internal')),
      status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
      helpful_yes int not null default 0,
      helpful_no int not null default 0,
      published_at timestamptz,
      updated_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      search tsvector generated always as (
        setweight(to_tsvector('english', title), 'A') ||
        setweight(to_tsvector('english', summary), 'B') ||
        setweight(to_tsvector('english', body), 'C')
      ) stored
    )`);
  await run(sql`create index kb_article_search_idx on platform.kb_article using gin (search)`);

  await run(sql`
    create table platform.announcement (
      id uuid primary key default gen_random_uuid(),
      title text not null check (length(title) between 1 and 200),
      body text not null check (length(body) between 1 and 10000),
      kind text not null check (kind in ('info', 'maintenance', 'feature')),
      channels text[] not null check (channels <@ '{banner,email}' and cardinality(channels) > 0),
      segment jsonb not null default '{}',
      starts_at timestamptz not null,
      ends_at timestamptz,
      published_at timestamptz,
      cancelled_at timestamptz,
      emailed_at timestamptz,
      created_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (ends_at is null or ends_at > starts_at)
    )`);
  await run(sql`
    create table platform.announcement_delivery (
      announcement_id uuid not null references platform.announcement (id) on delete cascade,
      tenant_id uuid not null references platform.tenant_directory (tenant_id) on delete cascade,
      status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'skipped')),
      recipients int not null default 0,
      attempts int not null default 0,
      error text,
      updated_at timestamptz not null default now(),
      primary key (announcement_id, tenant_id)
    )`);

  await run(sql`
    create table platform.status_component (
      key text primary key check (key ~ '^[a-z][a-z0-9_]{1,40}$'),
      name text not null check (length(name) between 1 and 100),
      description text not null default '',
      region text check (region in ('in', 'us')),
      sort int not null default 0,
      active boolean not null default true
    )`);
  await run(sql`
    create table platform.status_incident (
      id uuid primary key default gen_random_uuid(),
      kind text not null check (kind in ('incident', 'maintenance')),
      title text not null check (length(title) between 1 and 200),
      status text not null check (status in
        ('investigating', 'identified', 'monitoring', 'resolved', 'scheduled', 'in_progress', 'completed')),
      impact text not null check (impact in ('none', 'minor', 'major', 'critical')),
      components text[] not null default '{}',
      scheduled_start timestamptz,
      scheduled_end timestamptz,
      started_at timestamptz not null default now(),
      resolved_at timestamptz,
      created_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (kind = 'incident' or (scheduled_start is not null and scheduled_end > scheduled_start))
    )`);
  await run(sql`
    create table platform.status_incident_update (
      id uuid primary key default gen_random_uuid(),
      incident_id uuid not null references platform.status_incident (id) on delete cascade,
      status text not null,
      body text not null check (length(body) between 1 and 5000),
      created_by uuid references platform.staff (id) on delete set null,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.data_request (
      id uuid primary key default gen_random_uuid(),
      number bigint generated always as identity unique,
      tenant_id uuid not null references platform.tenant_directory (tenant_id),
      region text not null check (region in ('in', 'us')),
      kind text not null check (kind in ('tenant_export', 'tenant_deletion', 'dpdp_forward')),
      status text not null default 'received' check (status in
        ('received', 'awaiting_confirmation', 'awaiting_approval', 'scheduled', 'in_progress',
         'completed', 'rejected', 'cancelled', 'failed')),
      requested_by_staff_id uuid references platform.staff (id) on delete set null,
      requested_by_user_id uuid,
      requester_name text not null,
      due_at timestamptz not null,
      details jsonb not null default '{}',
      region_job_id uuid,
      region_request_id uuid,
      export_request_id uuid references platform.data_request (id),
      file jsonb,
      confirmed_at timestamptz,
      approved_by_staff_id uuid references platform.staff (id) on delete set null,
      approved_at timestamptz,
      scheduled_for timestamptz,
      completed_at timestamptz,
      cancelled_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(
    sql`create index data_request_tenant_idx on platform.data_request (tenant_id, created_at desc)`,
  );
  await run(sql`create index data_request_open_idx on platform.data_request (status, due_at)`);
  await run(sql`
    create table platform.data_request_event (
      id bigint generated always as identity primary key,
      request_id uuid not null references platform.data_request (id) on delete cascade,
      kind text not null,
      actor_staff_id uuid references platform.staff (id) on delete set null,
      data jsonb not null default '{}',
      at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.scheduled_job (
      name text primary key,
      last_run_at timestamptz
    )`);

  // ------------------------------------------------------------- defaults from the draft
  await run(sql`
    insert into platform.support_setting (key, value) values
      ('auto_close_days', '7'),
      ('reopen_days', '7'),
      ('data_request_due_days', '30'),
      ('deletion_cooloff_days', '14'),
      ('export_retention_days', '7'),
      ('deleted_export_retention_days', '30')`);

  const hours = JSON.stringify({
    mon: [['10:00', '18:00']],
    tue: [['10:00', '18:00']],
    wed: [['10:00', '18:00']],
    thu: [['10:00', '18:00']],
    fri: [['10:00', '18:00']],
    sat: [['10:00', '18:00']],
  });
  await run(sql`
    insert into platform.support_calendar (key, name, country, is_country_default, hours) values
      ('in_default', 'India: Mon–Sat 10:00–18:00', 'IN', true, ${hours}::jsonb),
      ('us_default', 'United States: Mon–Sat 10:00–18:00', 'US', true, ${hours}::jsonb)`);
  // National holidays to start from; staff add regional and festival holidays in the console.
  await run(sql`
    insert into platform.support_holiday (calendar_key, day, name) values
      ('in_default', '2027-01-26', 'Republic Day'),
      ('in_default', '2027-08-15', 'Independence Day'),
      ('in_default', '2027-10-02', 'Gandhi Jayanti'),
      ('us_default', '2026-12-25', 'Christmas Day'),
      ('us_default', '2027-01-01', 'New Year''s Day'),
      ('us_default', '2027-01-18', 'Martin Luther King Jr. Day'),
      ('us_default', '2027-02-15', 'Presidents'' Day'),
      ('us_default', '2027-05-31', 'Memorial Day'),
      ('us_default', '2027-06-18', 'Juneteenth (observed)'),
      ('us_default', '2027-07-05', 'Independence Day (observed)'),
      ('us_default', '2027-09-06', 'Labor Day'),
      ('us_default', '2027-10-11', 'Columbus Day'),
      ('us_default', '2027-11-11', 'Veterans Day'),
      ('us_default', '2027-11-25', 'Thanksgiving Day'),
      ('us_default', '2027-12-24', 'Christmas Day (observed)')`);

  // The draft's table (ADR 0006 §4). Minutes are business minutes unless p1_24x7.
  await run(sql`
    insert into platform.sla_policy
      (name, plan_key, channels, first_response_minutes, p1_response_minutes, p1_24x7) values
      ('Platform default', null, '{in_app,email}', 480, 480, false),
      ('Solo', 'solo', '{in_app,email}', 480, 480, false),
      ('Starter', 'starter', '{in_app,email,whatsapp}', 480, 240, false),
      ('Growth', 'growth', '{in_app,email,whatsapp,phone}', 240, 60, false),
      ('Enterprise', 'enterprise', '{in_app,email,whatsapp,phone}', 60, 30, true)`);

  await run(sql`
    insert into platform.support_queue (key, name, tier, description, categories, sort) values
      ('general', 'General', 'L1', 'How-to, account and other questions', '{how_to,account,other}', 1),
      ('billing', 'Billing', 'L1', 'Plans, invoices and payments', '{billing}', 2),
      ('technical', 'Technical', 'L2', 'Configuration, data fixes and bugs', '{configuration,data_fix,bug}', 3),
      ('engineering', 'Engineering (L3)', 'L3', 'Escalated to the developers', '{}', 4)`);

  await run(sql`
    insert into platform.canned_reply (title, body, queue_key) values
      ('Acknowledge', ${'Hello {{requester.name}},\n\nThank you for contacting EduSaaS support. We have your request ({{ticket.number}}) and are looking into it.\n\n{{agent.name}}'}, null),
      ('Need more detail', ${'Hello {{requester.name}},\n\nCould you tell us the steps you took, what you expected and what happened instead? A screenshot helps.\n\n{{agent.name}}'}, null)`);

  await run(sql`
    insert into platform.status_component (key, name, description, region, sort) values
      ('web', 'Web app', 'Sign-in and the web app', null, 1),
      ('api_in', 'Service (India)', 'Data and APIs for organisations in India', 'in', 2),
      ('api_us', 'Service (United States)', 'Data and APIs for organisations in the US', 'us', 3),
      ('payments', 'Payments', 'Subscription payments and checkout', null, 4),
      ('messaging', 'Notifications', 'Email, SMS and WhatsApp messages', null, 5)`);

  // ------------------------------------------------------------- grants
  for (const t of TABLES) {
    await run(
      sql`grant select, insert, update, delete on ${sql.raw(`platform.${t}`)} to edusaas_control`,
    );
  }
  for (const s of [
    'ticket_number_seq',
    'ticket_event_id_seq',
    'data_request_number_seq',
    'data_request_event_id_seq',
  ]) {
    await run(sql`grant usage, select on sequence ${sql.raw(`platform.${s}`)} to edusaas_control`);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  for (const t of [...TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`platform.${t}`)}`);
  }
}
