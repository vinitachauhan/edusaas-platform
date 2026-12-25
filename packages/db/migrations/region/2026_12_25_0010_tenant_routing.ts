import { sql, type Kysely } from 'kysely';

/**
 * Phase 13 in each region (ADR 0015 sections 2 and 3): where a tenant's data lives,
 * and the custom domain it answers on.
 *   - app.tenant_route: one optional row per tenant, read on every request by the
 *     tenant resolver. No row means the shared database and no custom domain.
 *       database_key  null = this shared database; otherwise a key of DEDICATED_DATABASES
 *       maintenance   true while a move or restore runs: requests are read-only
 *       custom_domain the verified host the tenant answers on (plus its DNS token)
 *   The table is routing data: it always stays in the shared regional database and
 *   the tenant copy tooling never moves it. Only the owner (operator scripts) writes
 *   database_key and maintenance; the API changes custom domains through the
 *   definer functions below, after its own permission check.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);

  await run(sql`
    create table app.tenant_route (
      tenant_id uuid primary key references app.tenant (tenant_id),
      database_key text check (database_key ~ '^[a-z][a-z0-9_]{1,30}$'),
      maintenance boolean not null default false,
      custom_domain text unique
        check (custom_domain ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$'
               and length(custom_domain) <= 253),
      custom_domain_token text check (custom_domain_token ~ '^[A-Za-z0-9_-]{20,64}$'),
      custom_domain_verified_at timestamptz,
      updated_at timestamptz not null default now(),
      check ((custom_domain is null) = (custom_domain_token is null)),
      check (custom_domain_verified_at is null or custom_domain is not null)
    )`);
  // Platform data, not tenant data: no tenant RLS, and no access for request code.
  await run(sql`revoke all on app.tenant_route from edusaas_app, edusaas_auth`);
  await run(sql`grant select on app.tenant_route to edusaas_auth`);

  // The tenant copy tooling runs as the owner and mirrors members' profiles (never
  // credentials); forced RLS would otherwise hide every account from it.
  await run(sql`create policy owner_tenant_copy on identity.user_account
    to edusaas_owner using (true) with check (true)`);

  await run(sql`
    create function app.set_custom_domain(p_tenant uuid, p_domain text, p_token text)
    returns void language sql security definer set search_path = pg_catalog, app as $$
      insert into app.tenant_route (tenant_id, custom_domain, custom_domain_token)
      values (p_tenant, p_domain, p_token)
      on conflict (tenant_id) do update
        set custom_domain = excluded.custom_domain,
            custom_domain_token = excluded.custom_domain_token,
            custom_domain_verified_at = null,
            updated_at = now()
    $$`);
  await run(sql`
    create function app.verify_custom_domain(p_tenant uuid, p_domain text)
    returns boolean language sql security definer set search_path = pg_catalog, app as $$
      with u as (
        update app.tenant_route
           set custom_domain_verified_at = now(), updated_at = now()
         where tenant_id = p_tenant and custom_domain = p_domain
        returning 1)
      select exists (select 1 from u)
    $$`);
  await run(sql`
    create function app.clear_custom_domain(p_tenant uuid)
    returns void language sql security definer set search_path = pg_catalog, app as $$
      update app.tenant_route
         set custom_domain = null, custom_domain_token = null,
             custom_domain_verified_at = null, updated_at = now()
       where tenant_id = p_tenant
    $$`);
  for (const f of [
    'app.set_custom_domain(uuid, text, text)',
    'app.verify_custom_domain(uuid, text)',
    'app.clear_custom_domain(uuid)',
  ]) {
    await run(sql`revoke execute on function ${sql.raw(f)} from public`);
    await run(sql`grant execute on function ${sql.raw(f)} to edusaas_auth`);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop function app.clear_custom_domain(uuid)`);
  await run(sql`drop function app.verify_custom_domain(uuid, text)`);
  await run(sql`drop function app.set_custom_domain(uuid, text, text)`);
  await run(sql`drop policy owner_tenant_copy on identity.user_account`);
  await run(sql`drop table app.tenant_route`);
}
