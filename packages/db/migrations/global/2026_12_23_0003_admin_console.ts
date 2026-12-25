import { sql, type Kysely } from 'kysely';

/**
 * Admin console (IMPLEMENTATION_PLAN Phase 2, ADR 0004):
 *   platform staff and their sign-in factors, platform roles, feature flags,
 *   impersonation and break-glass requests, and the platform audit log.
 *
 * Privileges become explicit per table: edusaas_edge (the public sign-in
 * service) no longer gets new platform tables by default, so it cannot read
 * staff credentials, flags or audit data. edusaas_control is the console API.
 */
const STAFF_TABLES = [
  'staff',
  'staff_invite',
  'staff_totp',
  'staff_passkey',
  'staff_recovery_code',
  'staff_sso',
  'staff_session',
  'auth_challenge',
  'role',
  'role_permission',
  'staff_role',
  'feature_flag',
  'feature_flag_rule',
  'impersonation',
  'break_glass',
] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // Grants from here on are explicit.
  await run(sql`alter default privileges in schema platform
    revoke select, insert, update, delete on tables from edusaas_edge`);
  await run(sql`alter default privileges in schema platform
    revoke usage, select on sequences from edusaas_edge`);
  await run(sql`grant usage on schema platform to edusaas_control`);

  // Tenant directory: what the console lists and searches (no personal data).
  await run(sql`alter table platform.tenant_directory
    add column name text,
    add column country text check (country ~ '^[A-Z]{2}$'),
    add column plan_key text,
    add column is_demo boolean not null default false`);
  await run(
    sql`create index tenant_directory_name_idx on platform.tenant_directory (lower(name) text_pattern_ops)`,
  );

  // Google/Microsoft subjects bound to a person on first use; later sign-ins must match the subject.
  await run(sql`
    create table platform.person_sso (
      provider text not null check (provider in ('google', 'microsoft')),
      subject_hmac text not null check (subject_hmac ~ '^[0-9a-f]{64}$'),
      person_id uuid not null references platform.person (id) on delete cascade,
      created_at timestamptz not null default now(),
      primary key (provider, subject_hmac),
      unique (provider, person_id)
    )`);
  await run(sql`grant select, insert on platform.person_sso to edusaas_edge`);

  // Edge SSO round trip: state, nonce and PKCE verifier stay server side, keyed by a hash of state.
  await run(sql`
    create table platform.sso_state (
      state_hash text primary key check (state_hash ~ '^[0-9a-f]{64}$'),
      provider text not null check (provider in ('google', 'microsoft')),
      nonce text not null,
      code_verifier text not null,
      return_to text,
      expires_at timestamptz not null,
      created_at timestamptz not null default now()
    )`);
  await run(sql`grant select, insert, delete on platform.sso_state to edusaas_edge`);

  // ------------------------------------------------------------------ staff
  await run(sql`
    create table platform.staff (
      id uuid primary key default gen_random_uuid(),
      email text not null unique check (email = lower(email) and email like '%_@_%'),
      display_name text not null check (length(display_name) between 1 and 200),
      status text not null default 'invited' check (status in ('invited', 'active', 'disabled')),
      password_hash text,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      last_sign_in_at timestamptz
    )`);

  await run(sql`
    create table platform.staff_invite (
      id uuid primary key default gen_random_uuid(),
      staff_id uuid not null references platform.staff (id) on delete cascade,
      token_hash text not null unique,
      invited_by uuid references platform.staff (id),
      expires_at timestamptz not null,
      accepted_at timestamptz,
      revoked_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.staff_totp (
      staff_id uuid primary key references platform.staff (id) on delete cascade,
      secret_encrypted text not null,
      confirmed_at timestamptz,
      last_used_step bigint,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table platform.staff_passkey (
      id uuid primary key default gen_random_uuid(),
      staff_id uuid not null references platform.staff (id) on delete cascade,
      credential_id text not null unique,
      public_key bytea not null,
      counter bigint not null default 0,
      transports text[] not null default '{}',
      name text not null default 'Passkey',
      created_at timestamptz not null default now(),
      last_used_at timestamptz
    )`);

  await run(sql`
    create table platform.staff_recovery_code (
      staff_id uuid not null references platform.staff (id) on delete cascade,
      code_hash text not null,
      used_at timestamptz,
      created_at timestamptz not null default now(),
      primary key (staff_id, code_hash)
    )`);

  await run(sql`
    create table platform.staff_sso (
      provider text not null check (provider in ('google', 'microsoft')),
      subject text not null,
      staff_id uuid not null references platform.staff (id) on delete cascade,
      created_at timestamptz not null default now(),
      primary key (provider, subject)
    )`);

  await run(sql`
    create table platform.staff_session (
      id uuid primary key default gen_random_uuid(),
      staff_id uuid not null references platform.staff (id) on delete cascade,
      token_hash text not null unique,
      amr text[] not null,
      user_agent text,
      ip inet,
      created_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz
    )`);
  await run(
    sql`create index staff_session_staff_idx on platform.staff_session (staff_id) where revoked_at is null`,
  );

  // Short-lived sign-in state: pending MFA, WebAuthn challenges, SSO state/nonce/PKCE verifier.
  await run(sql`
    create table platform.auth_challenge (
      id uuid primary key default gen_random_uuid(),
      purpose text not null check (purpose in ('mfa', 'webauthn_register', 'sso')),
      staff_id uuid references platform.staff (id) on delete cascade,
      token_hash text unique,
      payload jsonb not null default '{}',
      attempts int not null default 0,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  // ------------------------------------------------------------------ roles
  await run(sql`
    create table platform.role (
      id uuid primary key default gen_random_uuid(),
      template_key text unique,
      name text not null unique check (length(name) between 1 and 100),
      description text not null default '',
      is_system boolean not null default false,
      enabled boolean not null default true,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(sql`
    create table platform.role_permission (
      role_id uuid not null references platform.role (id) on delete cascade,
      permission_key text not null,
      primary key (role_id, permission_key)
    )`);
  await run(sql`
    create table platform.staff_role (
      staff_id uuid not null references platform.staff (id) on delete cascade,
      role_id uuid not null references platform.role (id) on delete restrict,
      granted_by uuid references platform.staff (id),
      granted_at timestamptz not null default now(),
      primary key (staff_id, role_id)
    )`);

  // ---------------------------------------------------------- feature flags
  await run(sql`
    create table platform.feature_flag (
      key text primary key check (key ~ '^[a-z][a-z0-9_.-]{1,99}$'),
      description text not null default '',
      default_enabled boolean not null default false,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);
  await run(sql`
    create table platform.feature_flag_rule (
      id uuid primary key default gen_random_uuid(),
      flag_key text not null references platform.feature_flag (key) on delete cascade,
      kind text not null check (kind in ('tenant', 'plan', 'org_type', 'percentage')),
      value text,
      percent int check (percent between 0 and 100),
      enabled boolean not null,
      created_by uuid references platform.staff (id),
      created_at timestamptz not null default now(),
      check ((kind = 'percentage') = (percent is not null)),
      check ((kind = 'percentage') = (value is null))
    )`);
  await run(
    sql`create unique index feature_flag_rule_unique on platform.feature_flag_rule (flag_key, kind, coalesce(value, ''))`,
  );

  // ------------------------------------------------------ impersonation
  await run(sql`
    create table platform.impersonation (
      id uuid primary key default gen_random_uuid(),
      requested_by uuid not null references platform.staff (id),
      tenant_id uuid not null references platform.tenant_directory (tenant_id),
      region text not null check (region in ('in', 'us')),
      target_person_id uuid not null references platform.person (id),
      target_identifier_masked text not null,
      ticket_ref text not null check (length(ticket_ref) between 1 and 100),
      reason text not null check (length(reason) between 10 and 1000),
      duration_minutes int not null check (duration_minutes between 5 and 60),
      status text not null default 'pending'
        check (status in ('pending', 'approved', 'rejected', 'cancelled', 'active', 'ended', 'expired')),
      decided_by uuid references platform.staff (id),
      decided_at timestamptz,
      decision_note text,
      started_at timestamptz,
      ends_at timestamptz,
      ended_at timestamptz,
      ended_by uuid references platform.staff (id),
      end_reason text,
      created_at timestamptz not null default now(),
      check (decided_by is null or decided_by <> requested_by)
    )`);
  await run(
    sql`create index impersonation_status_idx on platform.impersonation (status, created_at desc)`,
  );

  // ---------------------------------------------------------- break-glass
  await run(sql`
    create table platform.break_glass (
      id uuid primary key default gen_random_uuid(),
      requested_by uuid not null references platform.staff (id),
      tenant_id uuid not null references platform.tenant_directory (tenant_id),
      ticket_ref text not null check (length(ticket_ref) between 1 and 100),
      reason text not null check (length(reason) between 10 and 1000),
      duration_minutes int not null check (duration_minutes between 15 and 240),
      status text not null default 'pending'
        check (status in ('pending', 'approved', 'rejected', 'cancelled', 'revoked')),
      decided_by uuid references platform.staff (id),
      decided_at timestamptz,
      decision_note text,
      expires_at timestamptz,
      revoked_at timestamptz,
      revoked_by uuid references platform.staff (id),
      created_at timestamptz not null default now(),
      check (decided_by is null or decided_by <> requested_by)
    )`);
  await run(
    sql`create index break_glass_active_idx on platform.break_glass (requested_by, tenant_id) where status = 'approved'`,
  );

  // ---------------------------------------------------- platform audit log
  // One global hash chain; written only through platform.append_audit.
  await run(sql`
    create table platform.audit_log (
      seq bigint primary key,
      occurred_at timestamptz not null,
      actor_type text not null check (actor_type in ('staff', 'system')),
      actor_staff_id uuid,
      actor_label text,
      action text not null,
      target_type text,
      target_id text,
      tenant_id uuid,
      metadata jsonb not null default '{}',
      ip inet,
      prev_hash bytea,
      hash bytea not null
    )`);
  await run(sql`create index audit_log_tenant_idx on platform.audit_log (tenant_id, seq desc)`);
  await run(sql`create index audit_log_actor_idx on platform.audit_log (actor_staff_id, seq desc)`);
  await run(sql`create index audit_log_action_idx on platform.audit_log (action, seq desc)`);

  await run(sql`
    create function platform.audit_hash(
      p_prev bytea, p_seq bigint, p_at timestamptz, p_actor_type text, p_actor uuid, p_label text,
      p_action text, p_target_type text, p_target_id text, p_tenant uuid, p_metadata jsonb, p_ip inet
    ) returns bytea language sql immutable as $$
      select sha256(convert_to(concat_ws('|',
        coalesce(encode(p_prev, 'hex'), ''), p_seq::text,
        to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
        p_actor_type, coalesce(p_actor::text, ''), coalesce(p_label, ''),
        p_action, coalesce(p_target_type, ''), coalesce(p_target_id, ''), coalesce(p_tenant::text, ''),
        p_metadata::text, coalesce(host(p_ip), '')), 'UTF8'))
    $$`);

  await run(sql`
    create function platform.append_audit(
      p_actor_type text, p_actor uuid, p_label text, p_action text, p_target_type text, p_target_id text,
      p_tenant uuid, p_metadata jsonb, p_ip inet
    ) returns bigint language plpgsql security definer set search_path = pg_catalog, platform as $$
    declare
      prev_seq bigint;
      prev_hash bytea;
      s bigint;
      ts timestamptz := clock_timestamp();
    begin
      perform pg_advisory_xact_lock(hashtextextended('platform-audit', 0));
      select l.seq, l.hash into prev_seq, prev_hash from platform.audit_log l order by l.seq desc limit 1;
      s := coalesce(prev_seq, 0) + 1;
      insert into platform.audit_log (seq, occurred_at, actor_type, actor_staff_id, actor_label, action,
                                      target_type, target_id, tenant_id, metadata, ip, prev_hash, hash)
      values (s, ts, p_actor_type, p_actor, p_label, p_action, p_target_type, p_target_id, p_tenant,
              coalesce(p_metadata, '{}'), p_ip, prev_hash,
              platform.audit_hash(prev_hash, s, ts, p_actor_type, p_actor, p_label, p_action, p_target_type,
                                  p_target_id, p_tenant, coalesce(p_metadata, '{}'), p_ip));
      return s;
    end
    $$`);

  await run(sql`
    create function platform.verify_audit_chain() returns bigint language plpgsql stable as $$
    declare
      r record;
      expected_prev bytea := null;
    begin
      for r in select * from platform.audit_log order by seq loop
        if r.prev_hash is distinct from expected_prev
           or r.hash <> platform.audit_hash(r.prev_hash, r.seq, r.occurred_at, r.actor_type, r.actor_staff_id,
                                            r.actor_label, r.action, r.target_type, r.target_id, r.tenant_id,
                                            r.metadata, r.ip) then
          return r.seq;
        end if;
        expected_prev := r.hash;
      end loop;
      return null;
    end
    $$`);

  await run(sql`
    create function platform.forbid_change() returns trigger language plpgsql as $$
    begin
      raise exception '% is append-only', tg_table_name;
    end
    $$`);
  await run(sql`create trigger audit_log_append_only before update or delete on platform.audit_log
    for each row execute function platform.forbid_change()`);
  await run(sql`create trigger audit_log_no_truncate before truncate on platform.audit_log
    for each statement execute function platform.forbid_change()`);

  // -------------------------------------------------------------- grants
  for (const t of STAFF_TABLES) {
    await run(
      sql`grant select, insert, update, delete on ${sql.raw(`platform.${t}`)} to edusaas_control`,
    );
  }
  // The console reads the directories; it changes only a tenant's status and console fields.
  await run(sql`grant select on platform.person, platform.person_identifier, platform.person_region,
    platform.tenant_directory to edusaas_control`);
  await run(
    sql`grant update (status, name, plan_key, updated_at) on platform.tenant_directory to edusaas_control`,
  );
  await run(sql`grant select on platform.audit_log to edusaas_control`);
  await run(sql`revoke execute on function platform.append_audit(text, uuid, text, text, text, text, uuid, jsonb, inet),
    platform.verify_audit_chain(),
    platform.audit_hash(bytea, bigint, timestamptz, text, uuid, text, text, text, text, uuid, jsonb, inet) from public`);
  await run(sql`grant execute on function platform.append_audit(text, uuid, text, text, text, text, uuid, jsonb, inet),
    platform.verify_audit_chain(),
    platform.audit_hash(bytea, bigint, timestamptz, text, uuid, text, text, text, text, uuid, jsonb, inet) to edusaas_control`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop table platform.audit_log`);
  await run(
    sql`drop function platform.append_audit(text, uuid, text, text, text, text, uuid, jsonb, inet)`,
  );
  await run(sql`drop function platform.verify_audit_chain()`);
  await run(
    sql`drop function platform.audit_hash(bytea, bigint, timestamptz, text, uuid, text, text, text, text, uuid, jsonb, inet)`,
  );
  await run(sql`drop function platform.forbid_change()`);
  for (const t of [...STAFF_TABLES].reverse()) {
    await run(sql`drop table ${sql.raw(`platform.${t}`)}`);
  }
  await run(sql`drop table platform.sso_state`);
  await run(sql`drop table platform.person_sso`);
  await run(sql`revoke all on platform.person, platform.person_identifier, platform.person_region,
    platform.tenant_directory from edusaas_control`);
  await run(sql`drop index platform.tenant_directory_name_idx`);
  await run(sql`alter table platform.tenant_directory
    drop column name, drop column country, drop column plan_key, drop column is_demo`);
  await run(sql`revoke usage on schema platform from edusaas_control`);
  await run(sql`alter default privileges in schema platform
    grant select, insert, update, delete on tables to edusaas_edge`);
  await run(sql`alter default privileges in schema platform
    grant usage, select on sequences to edusaas_edge`);
}
