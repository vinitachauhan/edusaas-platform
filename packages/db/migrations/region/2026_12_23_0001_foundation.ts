import { sql, type Kysely } from 'kysely';

/**
 * Regional foundation: schemas, request-context functions and the standard RLS helper.
 *   app      – tenant tables (tenant_id + forced RLS)
 *   identity – people, credentials, sessions (user-scoped RLS; no tenant_id)
 * Runs as edusaas_owner. Runtime roles get data rights only, never ownership.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create schema app`.execute(db);
  await sql`create schema identity`.execute(db);

  await sql`grant usage on schema app to edusaas_app, edusaas_auth`.execute(db);
  await sql`grant usage on schema identity to edusaas_app, edusaas_auth`.execute(db);
  await sql`alter default privileges in schema app
    grant select, insert, update, delete on tables to edusaas_app`.execute(db);
  await sql`alter default privileges in schema app
    grant usage, select on sequences to edusaas_app`.execute(db);
  await sql`alter default privileges in schema identity
    grant select, insert, update, delete on tables to edusaas_auth`.execute(db);
  await sql`alter default privileges in schema identity
    grant usage, select on sequences to edusaas_auth`.execute(db);

  // Fail closed: with no tenant set this returns NULL, and tenant_id = NULL matches nothing.
  await sql`
    create function app.current_tenant_id() returns uuid
    language sql stable
    as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$`.execute(db);

  await sql`
    create function app.current_user_id() returns uuid
    language sql stable
    as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$`.execute(db);

  // Every tenant table calls this right after it is created.
  await sql`
    create function app.enable_tenant_rls(tbl regclass) returns void
    language plpgsql
    as $$
    begin
      execute format('alter table %s enable row level security', tbl);
      execute format('alter table %s force row level security', tbl);
      execute format(
        'create policy tenant_isolation on %s
           using (tenant_id = app.current_tenant_id())
           with check (tenant_id = app.current_tenant_id())',
        tbl);
    end
    $$`.execute(db);

  await sql`grant execute on function app.current_tenant_id() to edusaas_app, edusaas_auth`.execute(
    db,
  );
  await sql`grant execute on function app.current_user_id() to edusaas_app, edusaas_auth`.execute(
    db,
  );
  await sql`revoke execute on function app.enable_tenant_rls(regclass) from public`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function app.enable_tenant_rls(regclass)`.execute(db);
  await sql`drop function app.current_user_id()`.execute(db);
  await sql`drop function app.current_tenant_id()`.execute(db);
  for (const [schema, role] of [
    ['app', 'edusaas_app'],
    ['identity', 'edusaas_auth'],
  ] as const) {
    await sql`alter default privileges in schema ${sql.id(schema)}
      revoke select, insert, update, delete on tables from ${sql.id(role)}`.execute(db);
    await sql`alter default privileges in schema ${sql.id(schema)}
      revoke usage, select on sequences from ${sql.id(role)}`.execute(db);
  }
  // RESTRICT: refuses to drop if later migrations left objects behind.
  await sql`drop schema identity restrict`.execute(db);
  await sql`drop schema app restrict`.execute(db);
}
