import { sql, type Kysely } from 'kysely';

/**
 * Phase 13 (ADR 0015 section 2): app.tenant_route is routing data, read across all
 * tenants by the auth role and written only by the owner's tools and definer
 * functions. It still gets forced row-level security, with explicit policies for
 * those two roles, so the schema rule (every app table is RLS-protected) holds and a
 * future grant to another role exposes nothing by default.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`alter table app.tenant_route enable row level security`);
  await run(sql`alter table app.tenant_route force row level security`);
  await run(sql`create policy tenant_route_owner on app.tenant_route
    to edusaas_owner using (true) with check (true)`);
  await run(sql`create policy tenant_route_auth_read on app.tenant_route
    for select to edusaas_auth using (true)`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`drop policy tenant_route_auth_read on app.tenant_route`);
  await run(sql`drop policy tenant_route_owner on app.tenant_route`);
  await run(sql`alter table app.tenant_route no force row level security`);
  await run(sql`alter table app.tenant_route disable row level security`);
}
