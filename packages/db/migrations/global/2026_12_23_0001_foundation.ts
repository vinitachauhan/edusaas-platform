import { sql, type Kysely } from 'kysely';

/**
 * Control-plane foundation. The `platform` schema holds no student or academic
 * data (IMPLEMENTATION_PLAN D5). edusaas_edge gets data rights only.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`create schema platform`.execute(db);
  await sql`grant usage on schema platform to edusaas_edge`.execute(db);
  await sql`alter default privileges in schema platform
    grant select, insert, update, delete on tables to edusaas_edge`.execute(db);
  await sql`alter default privileges in schema platform
    grant usage, select on sequences to edusaas_edge`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter default privileges in schema platform
    revoke select, insert, update, delete on tables from edusaas_edge`.execute(db);
  await sql`alter default privileges in schema platform
    revoke usage, select on sequences from edusaas_edge`.execute(db);
  await sql`drop schema platform restrict`.execute(db);
}
