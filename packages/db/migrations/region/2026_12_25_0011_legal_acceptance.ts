import { sql, type Kysely } from 'kysely';

/**
 * Phase 13 in each region (ADR 0015 section 8): which version of each legal
 * document (the DPA, the US student-privacy terms) the organisation accepted,
 * when, and by whom. Append-only: a new version is a new row, never an edit.
 * Migration SQL stays ASCII-only (the test cluster's encoding is WIN1252).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  const run = (q: ReturnType<typeof sql>) => q.execute(db);
  await run(sql`
    create table app.legal_acceptance (
      id uuid primary key default gen_random_uuid(),
      tenant_id uuid not null references app.tenant (tenant_id),
      document text not null check (document ~ '^[a-z][a-z0-9_]{1,40}$'),
      version text not null check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
      accepted_by_user_id uuid not null,
      accepted_by_name text not null,
      accepted_at timestamptz not null default now(),
      ip inet,
      unique (tenant_id, id),
      unique (tenant_id, document, version)
    )`);
  await run(sql`select app.enable_tenant_rls('app.legal_acceptance'::regclass)`);
  await run(sql`revoke update, delete, truncate on app.legal_acceptance from edusaas_app`);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table app.legal_acceptance`.execute(db);
}
