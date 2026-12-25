import { sql, type Kysely } from 'kysely';

/**
 * Phase 13 in each region (ADR 0015 section 1): Enterprise API keys.
 *   - app.api_key: a tenant's keys, stored as SHA-256 hashes with a short prefix.
 *     Each key holds one role at tenant or branch scope, an optional expiry and an
 *     optional IP allowlist.
 *   - the 'api_key' actor type on the audit log
 *   - api_keys.manage for existing org owner roles
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
const ACTORS_BEFORE = ['user', 'impersonation', 'system', 'platform', 'device'];
const ACTORS_AFTER = [...ACTORS_BEFORE, 'api_key'];
const list = (xs: string[]) => sql.raw(xs.map((x) => `'${x}'`).join(', '));
const LIFTED = ['role', 'role_permission'];

export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table app.api_key (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null,
      name text not null check (length(name) between 1 and 80),
      role_id uuid not null,
      scope_type text not null check (scope_type in ('tenant', 'branch')),
      branch_id uuid,
      key_prefix text not null check (key_prefix ~ '^[a-z0-9]{8}$'),
      key_hash bytea not null unique,
      ip_allowlist cidr[] not null default '{}',
      expires_at timestamptz,
      last_used_at timestamptz,
      last_used_ip inet,
      created_by_user_id uuid not null,
      created_at timestamptz not null default now(),
      revoked_at timestamptz,
      unique (tenant_id, id),
      check ((scope_type = 'branch') = (branch_id is not null)),
      check (cardinality(ip_allowlist) <= 20),
      foreign key (tenant_id, role_id) references app.role (tenant_id, id),
      foreign key (tenant_id, branch_id) references app.branch (tenant_id, id)
    )`);
  await run(sql`create index api_key_tenant_idx on app.api_key (tenant_id, created_at desc)`);
  await run(sql`select app.enable_tenant_rls('app.api_key'::regclass)`);

  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in (${list(ACTORS_AFTER)}))`);

  // Forced RLS hides rows from the owner, so lift it while seeding.
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  await run(sql`
    insert into app.role_permission (tenant_id, role_id, permission_key)
    select r.tenant_id, r.id, 'api_keys.manage'
      from app.role r
     where r.template_key = 'org_owner'
    on conflict do nothing`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} no force row level security`);
  await run(sql`delete from app.role_permission where permission_key = 'api_keys.manage'`);
  for (const t of LIFTED)
    await run(sql`alter table ${sql.raw(`app.${t}`)} force row level security`);
  // The audit log is append-only: entries made by keys stay, so the old check is not validated.
  await run(sql`alter table app.audit_log drop constraint audit_log_actor_type_check`);
  await run(sql`alter table app.audit_log add constraint audit_log_actor_type_check
    check (actor_type in (${list(ACTORS_BEFORE)})) not valid`);
  await run(sql`drop table app.api_key`);
}
