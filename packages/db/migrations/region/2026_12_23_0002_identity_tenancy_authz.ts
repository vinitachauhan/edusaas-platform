import { sql, type Kysely } from 'kysely';

/**
 * Phase 1 regional schema (IMPLEMENTATION_PLAN §4.2–4.4, ADR 0003):
 *   identity – regional accounts (linked to a global person), MFA, sessions, OTP, security events
 *   app      – tenants, branches, departments, groups, subjects, students, guardians,
 *              memberships, roles, scoped role assignments, delegated grants, audit log
 *
 * Every app table carries tenant_id with forced RLS. Foreign keys inside a tenant
 * are composite (tenant_id, id), so a row can never point at another tenant's row.
 * edusaas_auth reads tenants and the signed-in user's memberships across tenants
 * (for routing and the tenant switcher) through narrow extra policies.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  // ---------------------------------------------------------------- identity
  await run(sql`
    create table identity.user_account (
      id uuid primary key default gen_random_uuid(),
      person_id uuid not null unique,
      display_name text not null check (length(display_name) between 1 and 200),
      email text,
      email_verified_at timestamptz,
      phone text check (phone ~ '^\\+[1-9][0-9]{7,14}$'),
      phone_verified_at timestamptz,
      password_hash text,
      is_home_region boolean not null default false,
      status text not null default 'active' check (status in ('active', 'locked', 'disabled')),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      check (email is not null or phone is not null),
      check (email is null or email = lower(email))
    )`);
  await run(
    sql`create unique index user_account_email_uq on identity.user_account (email) where email is not null`,
  );
  await run(
    sql`create unique index user_account_phone_uq on identity.user_account (phone) where phone is not null`,
  );

  await run(sql`
    create table identity.mfa_factor (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      kind text not null check (kind in ('totp')),
      secret_encrypted text not null,
      confirmed_at timestamptz,
      last_used_step bigint,
      created_at timestamptz not null default now(),
      unique (user_id, kind)
    )`);

  await run(sql`
    create table identity.session (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      token_hash text not null unique,
      amr text[] not null,
      mfa_verified_at timestamptz,
      user_agent text,
      ip inet,
      created_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      expires_at timestamptz not null,
      revoked_at timestamptz
    )`);
  await run(
    sql`create index session_user_idx on identity.session (user_id) where revoked_at is null`,
  );

  // Second login step after a correct password or OTP, when the account has MFA.
  await run(sql`
    create table identity.mfa_challenge (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      token_hash text not null unique,
      amr text[] not null,
      attempts int not null default 0,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  await run(sql`
    create table identity.otp_challenge (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references identity.user_account (id) on delete cascade,
      purpose text not null check (purpose in ('login')),
      channel text not null check (channel in ('sms', 'email')),
      code_hash text not null,
      attempts int not null default 0,
      expires_at timestamptz not null,
      consumed_at timestamptz,
      created_at timestamptz not null default now()
    )`);

  // Replay protection for edge assertions.
  await run(sql`
    create table identity.used_assertion (
      jti text primary key,
      expires_at timestamptz not null
    )`);

  // Logins, MFA changes, password changes: append-only.
  await run(sql`
    create table identity.security_event (
      id bigint generated always as identity primary key,
      user_id uuid references identity.user_account (id) on delete set null,
      event text not null,
      ip inet,
      user_agent text,
      metadata jsonb not null default '{}',
      occurred_at timestamptz not null default now()
    )`);
  await run(
    sql`create index security_event_user_idx on identity.security_event (user_id, occurred_at desc)`,
  );

  for (const t of [
    'user_account',
    'mfa_factor',
    'session',
    'mfa_challenge',
    'otp_challenge',
    'used_assertion',
    'security_event',
  ]) {
    await run(sql`alter table ${sql.raw(`identity.${t}`)} enable row level security`);
    await run(sql`alter table ${sql.raw(`identity.${t}`)} force row level security`);
    await run(
      sql`create policy auth_service on ${sql.raw(`identity.${t}`)} to edusaas_auth using (true) with check (true)`,
    );
  }
  await run(sql`revoke update, delete, truncate on identity.security_event from edusaas_auth`);

  // ---------------------------------------------------------------- tenancy
  await run(sql`
    create table app.tenant (
      tenant_id uuid primary key,
      name text not null check (length(name) between 1 and 200),
      subdomain text not null unique check (subdomain ~ '^[a-z0-9]([a-z0-9-]{1,61}[a-z0-9])?$'),
      org_type text not null check (org_type in ('school', 'college', 'coaching', 'tuition', 'individual')),
      country char(2) not null,
      timezone text not null,
      currency char(3) not null,
      locale text not null default 'en',
      subscription_state text not null default 'trialing' check (subscription_state in
        ('trialing', 'complimentary', 'active', 'past_due', 'read_only', 'suspended', 'cancelled', 'deleted')),
      -- NULL = every module (until plans arrive in Phase 3).
      enabled_modules text[],
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )`);

  await run(sql`
    create table app.branch (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      name text not null,
      code text,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name)
    )`);

  await run(sql`
    create table app.department (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      name text not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, branch_id, name),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade
    )`);

  // One entity for class/section, programme/semester, course/batch (draft: "Internally both are the same group entity").
  await run(sql`
    create table app.academic_group (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      parent_id uuid,
      department_id uuid,
      kind text not null check (kind in
        ('class', 'section', 'department_programme', 'programme', 'semester', 'course', 'batch')),
      name text not null,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      check (parent_id is null or parent_id <> id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, parent_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, department_id) references app.department (tenant_id, id) on delete set null (department_id)
    )`);
  await run(
    sql`create index academic_group_parent_idx on app.academic_group (tenant_id, parent_id)`,
  );

  await run(sql`
    create table app.subject (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      department_id uuid,
      name text not null,
      code text,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name),
      foreign key (tenant_id, department_id) references app.department (tenant_id, id) on delete set null (department_id)
    )`);

  await run(sql`
    create table app.membership (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      user_id uuid not null references identity.user_account (id),
      status text not null default 'active' check (status in ('invited', 'active', 'suspended')),
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, user_id)
    )`);
  await run(sql`create index membership_user_idx on app.membership (user_id)`);

  // Minimal student record for scope checks; Phase 5 adds the full profile and yearly enrolment.
  await run(sql`
    create table app.student (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      branch_id uuid not null,
      group_id uuid not null,
      membership_id uuid,
      full_name text not null,
      admission_no text,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, admission_no),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete set null (membership_id)
    )`);

  await run(sql`
    create table app.guardian_link (
      tenant_id uuid not null,
      student_id uuid not null,
      guardian_membership_id uuid not null,
      relationship text not null default 'guardian',
      created_at timestamptz not null default now(),
      primary key (tenant_id, student_id, guardian_membership_id),
      foreign key (tenant_id, student_id) references app.student (tenant_id, id) on delete cascade,
      foreign key (tenant_id, guardian_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);

  // ---------------------------------------------------------------- roles and permissions
  const scopeTypes = sql.raw(
    `('tenant', 'branch_set', 'branch', 'department', 'group', 'subject_in_group', 'self', 'linked_children')`,
  );
  await run(sql`
    create table app.role (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      template_key text,
      name text not null check (length(name) between 1 and 100),
      description text not null default '',
      default_scope text not null check (default_scope in ${scopeTypes}),
      allowed_scopes text[] not null check (cardinality(allowed_scopes) > 0),
      requires_mfa boolean not null default false,
      enabled boolean not null default true,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (tenant_id, id),
      unique (tenant_id, name),
      unique (tenant_id, template_key),
      check (default_scope = any (allowed_scopes))
    )`);

  await run(sql`
    create table app.role_permission (
      tenant_id uuid not null,
      role_id uuid not null,
      permission_key text not null check (permission_key ~ '^[a-z][a-z_]*(\\.[a-z][a-z_]*){1,2}$'),
      primary key (tenant_id, role_id, permission_key),
      foreign key (tenant_id, role_id) references app.role (tenant_id, id) on delete cascade
    )`);

  await run(sql`
    create table app.role_assignment (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      membership_id uuid not null,
      role_id uuid not null,
      scope_type text not null check (scope_type in ${scopeTypes}),
      branch_id uuid,
      branch_ids uuid[],
      department_id uuid,
      group_id uuid,
      subject_id uuid,
      created_by_membership_id uuid,
      created_at timestamptz not null default now(),
      unique (tenant_id, id),
      foreign key (tenant_id, membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, role_id) references app.role (tenant_id, id) on delete cascade,
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id) on delete cascade,
      foreign key (tenant_id, department_id) references app.department (tenant_id, id) on delete cascade,
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, subject_id) references app.subject (tenant_id, id) on delete cascade,
      check (case scope_type
        when 'tenant' then num_nonnulls(branch_id, branch_ids, department_id, group_id, subject_id) = 0
        when 'self' then num_nonnulls(branch_id, branch_ids, department_id, group_id, subject_id) = 0
        when 'linked_children' then num_nonnulls(branch_id, branch_ids, department_id, group_id, subject_id) = 0
        when 'branch_set' then branch_ids is not null and cardinality(branch_ids) > 0
          and num_nonnulls(branch_id, department_id, group_id, subject_id) = 0
        when 'branch' then branch_id is not null and num_nonnulls(branch_ids, department_id, group_id, subject_id) = 0
        when 'department' then department_id is not null and num_nonnulls(branch_id, branch_ids, group_id, subject_id) = 0
        when 'group' then group_id is not null and num_nonnulls(branch_id, branch_ids, department_id, subject_id) = 0
        when 'subject_in_group' then group_id is not null and subject_id is not null
          and num_nonnulls(branch_id, branch_ids, department_id) = 0
      end)
    )`);
  await run(sql`
    create unique index role_assignment_uq on app.role_assignment
      (tenant_id, membership_id, role_id, scope_type, branch_id, branch_ids, department_id, group_id, subject_id)
      nulls not distinct`);
  await run(
    sql`create index role_assignment_member_idx on app.role_assignment (tenant_id, membership_id)`,
  );

  // Class Teacher → Class Representative extra permissions (draft: Class Representatives).
  await run(sql`
    create table app.delegated_grant (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      group_id uuid not null,
      grantor_membership_id uuid not null,
      grantee_membership_id uuid not null,
      permission_key text not null,
      created_at timestamptz not null default now(),
      revoked_at timestamptz,
      revoked_by_membership_id uuid,
      unique (tenant_id, id),
      foreign key (tenant_id, group_id) references app.academic_group (tenant_id, id) on delete cascade,
      foreign key (tenant_id, grantor_membership_id) references app.membership (tenant_id, id) on delete cascade,
      foreign key (tenant_id, grantee_membership_id) references app.membership (tenant_id, id) on delete cascade
    )`);
  await run(sql`
    create unique index delegated_grant_active_uq on app.delegated_grant
      (tenant_id, group_id, grantee_membership_id, permission_key) where revoked_at is null`);

  // ---------------------------------------------------------------- audit log (hash-chained, append-only)
  await run(sql`
    create table app.audit_log (
      id bigint generated always as identity primary key,
      tenant_id uuid not null references app.tenant (tenant_id) on delete cascade,
      seq bigint not null,
      occurred_at timestamptz not null,
      actor_type text not null check (actor_type in ('user', 'impersonation', 'system')),
      actor_user_id uuid,
      actor_membership_id uuid,
      action text not null,
      target_type text,
      target_id text,
      metadata jsonb not null default '{}',
      ip inet,
      prev_hash bytea,
      hash bytea not null,
      unique (tenant_id, seq)
    )`);

  // Canonical hash of one entry; used by append and by verification.
  await run(sql`
    create function app.audit_hash(
      p_prev bytea, p_tenant uuid, p_seq bigint, p_at timestamptz, p_actor_type text, p_actor_user uuid,
      p_actor_membership uuid, p_action text, p_target_type text, p_target_id text, p_metadata jsonb, p_ip inet
    ) returns bytea language sql immutable as $$
      select sha256(convert_to(concat_ws('|',
        coalesce(encode(p_prev, 'hex'), ''), p_tenant::text, p_seq::text,
        to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
        p_actor_type, coalesce(p_actor_user::text, ''), coalesce(p_actor_membership::text, ''),
        p_action, coalesce(p_target_type, ''), coalesce(p_target_id, ''),
        p_metadata::text, coalesce(host(p_ip), '')), 'UTF8'))
    $$`);

  // The only way to write to the audit log. Tenant and user come from the transaction context.
  await run(sql`
    create function app.append_audit(
      p_action text, p_target_type text, p_target_id text, p_metadata jsonb, p_ip inet, p_actor_membership uuid
    ) returns bigint language plpgsql security definer set search_path = pg_catalog, app as $$
    declare
      t uuid := app.current_tenant_id();
      u uuid := app.current_user_id();
      a text := coalesce(nullif(current_setting('app.actor_type', true), ''), 'user');
      prev_seq bigint;
      prev_hash bytea;
      s bigint;
      ts timestamptz := clock_timestamp();
    begin
      if t is null then raise exception 'append_audit: no tenant in context'; end if;
      perform pg_advisory_xact_lock(hashtextextended('audit:' || t::text, 0));
      select l.seq, l.hash into prev_seq, prev_hash from app.audit_log l
        where l.tenant_id = t order by l.seq desc limit 1;
      s := coalesce(prev_seq, 0) + 1;
      insert into app.audit_log (tenant_id, seq, occurred_at, actor_type, actor_user_id, actor_membership_id,
                                 action, target_type, target_id, metadata, ip, prev_hash, hash)
      values (t, s, ts, a, u, p_actor_membership, p_action, p_target_type, p_target_id,
              coalesce(p_metadata, '{}'), p_ip, prev_hash,
              app.audit_hash(prev_hash, t, s, ts, a, u, p_actor_membership, p_action, p_target_type,
                             p_target_id, coalesce(p_metadata, '{}'), p_ip));
      return s;
    end
    $$`);

  // Returns the first sequence number whose hash or link does not match, or NULL if the chain is intact.
  await run(sql`
    create function app.verify_audit_chain() returns bigint language plpgsql stable as $$
    declare
      r record;
      expected_prev bytea := null;
    begin
      for r in select * from app.audit_log where tenant_id = app.current_tenant_id() order by seq loop
        if r.prev_hash is distinct from expected_prev
           or r.hash <> app.audit_hash(r.prev_hash, r.tenant_id, r.seq, r.occurred_at, r.actor_type, r.actor_user_id,
                                       r.actor_membership_id, r.action, r.target_type, r.target_id, r.metadata, r.ip) then
          return r.seq;
        end if;
        expected_prev := r.hash;
      end loop;
      return null;
    end
    $$`);

  await run(sql`
    create function app.forbid_change() returns trigger language plpgsql as $$
    begin
      raise exception '% is append-only', tg_table_name;
    end
    $$`);
  await run(sql`create trigger audit_log_append_only before update or delete on app.audit_log
    for each row execute function app.forbid_change()`);
  await run(sql`create trigger security_event_append_only before update or delete on identity.security_event
    for each row execute function app.forbid_change()`);

  // ---------------------------------------------------------------- RLS and grants
  for (const t of [
    'tenant',
    'branch',
    'department',
    'academic_group',
    'subject',
    'membership',
    'student',
    'guardian_link',
    'role',
    'role_permission',
    'role_assignment',
    'delegated_grant',
    'audit_log',
  ]) {
    await run(sql`select app.enable_tenant_rls(${sql.lit(`app.${t}`)}::regclass)`);
  }

  await run(sql`revoke insert, update, delete, truncate on app.audit_log from edusaas_app`);
  await run(
    sql`grant execute on function app.append_audit(text, text, text, jsonb, inet, uuid) to edusaas_app`,
  );
  await run(sql`grant execute on function app.verify_audit_chain() to edusaas_app`);
  await run(
    sql`revoke execute on function app.audit_hash(bytea, uuid, bigint, timestamptz, text, uuid, uuid, text, text, text, jsonb, inet) from public`,
  );
  await run(
    sql`grant execute on function app.audit_hash(bytea, uuid, bigint, timestamptz, text, uuid, uuid, text, text, text, jsonb, inet) to edusaas_app`,
  );

  // Provisioning inserts a tenant row inside that new tenant's RLS context (WITH CHECK pins it to
  // app.tenant_id), so no request can create or touch another tenant. Tenants are never deleted by the app.
  await run(sql`revoke delete, truncate on app.tenant from edusaas_app`);

  // Auth service: resolve tenants by subdomain, list the signed-in user's memberships across tenants.
  await run(
    sql`grant select on app.tenant, app.membership, app.role, app.role_assignment to edusaas_auth`,
  );
  await run(
    sql`create policy auth_resolve_tenant on app.tenant for select to edusaas_auth using (true)`,
  );
  await run(sql`create policy auth_own_memberships on app.membership for select to edusaas_auth
    using (user_id = app.current_user_id())`);
  await run(sql`create policy auth_own_assignments on app.role_assignment for select to edusaas_auth
    using (membership_id in (select id from app.membership where user_id = app.current_user_id()))`);
  await run(sql`create policy auth_roles_of_own_assignments on app.role for select to edusaas_auth
    using (id in (select role_id from app.role_assignment)) `);

  // Tenant requests can read profiles of members of the current tenant only, and never credentials.
  await run(
    sql`grant select (id, display_name, email, phone, status, created_at) on identity.user_account to edusaas_app`,
  );
  await run(sql`
    create policy tenant_member_profiles on identity.user_account for select to edusaas_app
      using (id = app.current_user_id()
             or exists (select 1 from app.membership m where m.user_id = user_account.id))`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  // Policies that reference other tables must go before those tables.
  await run(sql`drop policy tenant_member_profiles on identity.user_account`);
  await run(sql`drop policy auth_roles_of_own_assignments on app.role`);
  await run(sql`drop policy auth_own_assignments on app.role_assignment`);
  await run(
    sql`revoke select (id, display_name, email, phone, status, created_at) on identity.user_account from edusaas_app`,
  );
  await run(
    sql`revoke select on app.tenant, app.membership, app.role, app.role_assignment from edusaas_auth`,
  );
  for (const t of [
    'audit_log',
    'delegated_grant',
    'role_assignment',
    'role_permission',
    'role',
    'guardian_link',
    'student',
    'membership',
    'subject',
    'academic_group',
    'department',
    'branch',
    'tenant',
  ]) {
    await run(sql`drop table ${sql.raw(`app.${t}`)}`);
  }
  await run(sql`drop function app.verify_audit_chain()`);
  await run(sql`drop function app.append_audit(text, text, text, jsonb, inet, uuid)`);
  await run(
    sql`drop function app.audit_hash(bytea, uuid, bigint, timestamptz, text, uuid, uuid, text, text, text, jsonb, inet)`,
  );
  for (const t of [
    'security_event',
    'used_assertion',
    'otp_challenge',
    'mfa_challenge',
    'session',
    'mfa_factor',
    'user_account',
  ]) {
    await run(sql`drop table ${sql.raw(`identity.${t}`)}`);
  }
  await run(sql`drop function app.forbid_change()`);
}
