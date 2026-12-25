import { sql, type Kysely } from 'kysely';

/**
 * Phase 4 in each region (ADR 0006 §10–11):
 *   - app.data_job: background jobs (tenant export, person export, tenant deletion).
 *     The row is the source of truth; BullMQ only wakes the worker.
 *   - app.privacy_request (+ events): DPDP requests about a person's data in a tenant.
 *   - app.purge_tenant(): the one path that deletes a tenant, audit log included.
 *   - support.contact and privacy.requests.manage for roles made from the templates
 *     that now include them.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`alter table app.tenant
    add column privacy_due_days int not null default 30 check (privacy_due_days between 1 and 90)`);

  // No foreign key to app.tenant: a deletion job's row outlives the tenant it deleted.
  await run(sql`
    create table app.data_job (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      kind text not null check (kind in ('tenant_export', 'person_export', 'tenant_deletion')),
      status text not null default 'queued'
        check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
      params jsonb not null default '{}',
      requested_by_user_id uuid,
      control_request_id uuid,
      privacy_request_id uuid,
      attempts int not null default 0,
      run_after timestamptz not null default now(),
      started_at timestamptz,
      heartbeat_at timestamptz,
      finished_at timestamptz,
      error text,
      result jsonb,
      file_key text,
      file_expires_at timestamptz,
      file_deleted_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(sql`create index data_job_pending_idx on app.data_job (status, run_after)`);
  await run(sql`create index data_job_tenant_idx on app.data_job (tenant_id, created_at desc)`);
  await run(sql`select app.enable_tenant_rls('app.data_job'::regclass)`);

  await run(sql`
    create table app.privacy_request (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      number bigint generated always as identity,
      kind text not null check (kind in ('access', 'correction', 'erasure', 'grievance', 'nomination')),
      status text not null default 'received'
        check (status in ('received', 'in_progress', 'completed', 'rejected')),
      channel text not null check (channel in ('self_service', 'staff_recorded', 'forwarded')),
      subject_user_id uuid,
      subject_name text not null check (length(subject_name) between 1 and 200),
      subject_contact text,
      submitted_by_user_id uuid,
      description text not null check (length(description) between 1 and 5000),
      due_at timestamptz not null,
      response text check (length(response) <= 10000),
      outcome jsonb not null default '{}',
      control_request_id uuid,
      data_job_id uuid,
      completed_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id)
    )`);
  await run(
    sql`create index privacy_request_open_idx on app.privacy_request (tenant_id, status, due_at)`,
  );
  await run(
    sql`create index privacy_request_subject_idx on app.privacy_request (tenant_id, subject_user_id)`,
  );
  await run(sql`select app.enable_tenant_rls('app.privacy_request'::regclass)`);

  await run(sql`
    create table app.privacy_request_event (
      id bigint generated always as identity primary key,
      tenant_id uuid not null,
      request_id uuid not null,
      kind text not null,
      actor_user_id uuid,
      actor_type text not null default 'user',
      data jsonb not null default '{}',
      at timestamptz not null default now(),
      foreign key (tenant_id, request_id) references app.privacy_request (tenant_id, id) on delete cascade
    )`);
  await run(sql`select app.enable_tenant_rls('app.privacy_request_event'::regclass)`);

  // Jobs are claimed per tenant under RLS. The worker and sweeper first need to know which
  // tenants have pending jobs: these return ids only, never job contents.
  await run(sql`
    create function app.pending_data_jobs(p_stale interval)
    returns table (job_id uuid, tenant_id uuid)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select j.id, j.tenant_id from app.data_job j
      where (j.status = 'queued' and j.run_after <= now())
         or (j.status = 'running' and coalesce(j.heartbeat_at, j.started_at) < now() - p_stale)
      order by j.run_after
      limit 100
    $$`);
  await run(sql`revoke execute on function app.pending_data_jobs(interval) from public`);
  await run(sql`grant execute on function app.pending_data_jobs(interval) to edusaas_app`);

  // Support requests carry the requester's global person id (inbound matching, ADR 0006 §2).
  await run(sql`grant select (person_id) on identity.user_account to edusaas_app`);

  // The sweeper deletes expired export files across tenants, including deleted ones.
  await run(sql`
    create function app.expired_data_files()
    returns table (job_id uuid, tenant_id uuid, file_key text)
    language sql stable security definer set search_path = pg_catalog, app as $$
      select j.id, j.tenant_id, j.file_key from app.data_job j
      where j.file_key is not null and j.file_deleted_at is null and j.file_expires_at <= now()
      order by j.file_expires_at
      limit 500
    $$`);
  await run(sql`revoke execute on function app.expired_data_files() from public`);
  await run(sql`grant execute on function app.expired_data_files() to edusaas_app`);

  // The audit log stays append-only, except when the purge below deletes a whole tenant.
  await run(sql`
    create or replace function app.forbid_change() returns trigger language plpgsql as $$
    begin
      if tg_op = 'DELETE' and tg_table_schema = 'app' and tg_table_name = 'audit_log'
         and current_setting('app.purging', true) = old.tenant_id::text then
        return old;
      end if;
      raise exception '% is append-only', tg_table_name;
    end
    $$`);

  // Tenant deletion (ADR 0006 §10). The application role cannot delete tenants or audit
  // entries itself; this function can, but only for the tenant whose RLS context is set and
  // only while that tenant's scheduled deletion job is running.
  await run(sql`
    create function app.purge_tenant(p_tenant uuid) returns void
    language plpgsql security definer set search_path = pg_catalog, app as $$
    declare
      tbl text;
      remaining int;
    begin
      if p_tenant is null or p_tenant is distinct from app.current_tenant_id() then
        raise exception 'purge_tenant must run in the tenant''s own context';
      end if;
      if not exists (
        select 1 from app.data_job
        where tenant_id = p_tenant and kind = 'tenant_deletion' and status = 'running' and run_after <= now()
      ) then
        raise exception 'purge_tenant needs a running, due deletion job for this tenant';
      end if;
      perform set_config('app.purging', p_tenant::text, true);
      -- Child tables first, in passes: some foreign keys between tenant tables do not cascade
      -- (e.g. student -> branch), and PostgreSQL checks those before every cascade has run.
      -- A pass skips a table whose rows are still referenced; the next pass gets them.
      for pass in 1..20 loop
        remaining := 0;
        for tbl in
          select c.relname from pg_class c
          join pg_namespace n on n.oid = c.relnamespace
          join pg_attribute a on a.attrelid = c.oid and a.attname = 'tenant_id' and not a.attisdropped
          where n.nspname = 'app' and c.relkind = 'r' and c.relname not in ('tenant', 'data_job')
          order by c.relname
        loop
          begin
            execute format('delete from app.%I where tenant_id = $1', tbl) using p_tenant;
          exception when foreign_key_violation then
            remaining := remaining + 1;
          end;
        end loop;
        exit when remaining = 0;
      end loop;
      if remaining > 0 then
        raise exception 'purge_tenant could not remove every row (% tables still referenced)', remaining;
      end if;
      delete from app.tenant where tenant_id = p_tenant;
      perform set_config('app.purging', '', true);
    end
    $$`);
  await run(sql`revoke execute on function app.purge_tenant(uuid) from public`);
  await run(sql`grant execute on function app.purge_tenant(uuid) to edusaas_app`);

  // Roles made from templates before this migration get the new permissions (the code
  // templates now include them). Forced RLS hides rows from the owner, so lift it briefly.
  await run(sql`alter table app.role no force row level security`);
  await run(sql`alter table app.role_permission no force row level security`);
  await run(sql`
    insert into app.role_permission (tenant_id, role_id, permission_key)
    select r.tenant_id, r.id, p.key
    from app.role r
    cross join (values ('support.contact'), ('privacy.requests.manage')) as p (key)
    where (p.key = 'support.contact' and r.template_key in
            ('org_owner', 'director', 'manager', 'principal', 'vice_principal', 'hod', 'accountant'))
       or (p.key = 'privacy.requests.manage' and r.template_key = 'org_owner')
    on conflict do nothing`);
  await run(sql`alter table app.role force row level security`);
  await run(sql`alter table app.role_permission force row level security`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`alter table app.role_permission no force row level security`);
  await run(
    sql`delete from app.role_permission where permission_key in ('support.contact', 'privacy.requests.manage')`,
  );
  await run(sql`alter table app.role_permission force row level security`);
  await run(sql`drop function app.purge_tenant(uuid)`);
  await run(sql`
    create or replace function app.forbid_change() returns trigger language plpgsql as $$
    begin
      raise exception '% is append-only', tg_table_name;
    end
    $$`);
  await run(sql`revoke select (person_id) on identity.user_account from edusaas_app`);
  await run(sql`drop function app.expired_data_files()`);
  await run(sql`drop function app.pending_data_jobs(interval)`);
  await run(sql`drop table app.privacy_request_event`);
  await run(sql`drop table app.privacy_request`);
  await run(sql`drop table app.data_job`);
  await run(sql`alter table app.tenant drop column privacy_due_days`);
}
