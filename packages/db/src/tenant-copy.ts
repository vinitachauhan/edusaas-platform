import { type Kysely, sql } from 'kysely';

/**
 * Copies one tenant's rows between two regional databases at the same migration
 * version (ADR 0015 sections 2 and 4). Used to move a tenant into a dedicated
 * database and to restore one tenant from a point-in-time copy.
 *
 * - The tables are read from the catalogue: every table with a tenant_id column,
 *   so a table added by a later migration is copied without changing this file.
 * - The source is read in one REPEATABLE READ snapshot, the target written in one
 *   transaction: a failure leaves the target as it was.
 * - Rows travel as JSON built by Postgres (to_jsonb / jsonb_populate_recordset), so
 *   every type (bytea, inet, cidr[], tsvector, numeric) round-trips exactly.
 * - The target runs with session_replication_role = replica: no triggers (audit
 *   chain, append-only guards, updated_at) and no FK checks fire on the copy, so
 *   rows arrive exactly as they were, in any order.
 * - Generated columns are left out (the target computes them); identity columns
 *   keep their values (OVERRIDING SYSTEM VALUE) and their sequences are moved past them.
 *
 * Both connections must be the database owner (edusaas_owner): RLS stays forced, and
 * the tenant's rows are visible because app.tenant_id is set, exactly as for requests.
 * The owner needs SET on session_replication_role (packages/db/sql/local-roles.sql,
 * and Terraform in AWS).
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = Kysely<any>;

/** Routing and bookkeeping tables: never tenant data, never copied. */
export const NOT_TENANT_DATA = new Set(['app.tenant_route']);

export interface TenantTableInfo {
  /** schema.table */
  name: string;
  /** Insertable columns (generated columns left out), in catalogue order. */
  columns: string[];
  identity: boolean;
  /** Sequences behind identity or serial columns: [sequence, column]. */
  sequences: [string, string][];
}

export interface CopyTenantOptions {
  source: AnyDb;
  target: AnyDb;
  tenantId: string;
  /** Tables to leave alone in the target (restore keeps the live app.tenant row). */
  skipTables?: string[];
  /** Mirror the members' profiles (identity.user_account, no credentials). Default true. */
  profiles?: boolean;
  batchSize?: number;
  log?: (line: string) => void;
}

export interface CopyTenantReport {
  tables: { name: string; rows: number }[];
  rows: number;
  profiles: number;
  ms: number;
}

export interface TableComparison {
  name: string;
  source: { rows: number; digest: string | null };
  target: { rows: number; digest: string | null };
  same: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_COLUMNS = ['id', 'person_id', 'display_name', 'email', 'phone', 'status'];

const q = (ident: string) => '"' + ident.replace(/"/g, '""') + '"';
const qualified = (name: string) =>
  name
    .split('.')
    .map((p) => q(p))
    .join('.');

async function tenantContext(trx: AnyDb, tenantId: string) {
  await sql`select set_config('app.tenant_id', ${tenantId}, true),
                   set_config('app.actor_type', 'system', true)`.execute(trx);
}

/** Every table holding tenant rows, from the catalogue. */
export async function tenantTables(db: AnyDb): Promise<TenantTableInfo[]> {
  const { rows } = await sql<{
    name: string;
    columns: string[];
    identity: boolean;
    sequences: [string, string][] | null;
  }>`
    select n.nspname || '.' || c.relname as name,
           array_agg(a.attname::text order by a.attnum) filter (where a.attgenerated = '') as columns,
           bool_or(a.attidentity = 'a') as identity,
           array_agg(array[pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname), a.attname::text])
             filter (where pg_get_serial_sequence(quote_ident(n.nspname) || '.' || quote_ident(c.relname), a.attname) is not null) as sequences
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
     where c.relkind in ('r', 'p') and not c.relispartition
       and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
       and exists (select 1 from pg_attribute t
                    where t.attrelid = c.oid and t.attname = 'tenant_id' and not t.attisdropped)
     group by n.nspname, c.relname
     order by 1`.execute(db);
  return rows
    .filter((r) => !NOT_TENANT_DATA.has(r.name))
    .map((r) => ({
      name: r.name,
      columns: r.columns,
      identity: r.identity,
      sequences: r.sequences ?? [],
    }));
}

/** Both databases must be at the same migration, or the column lists differ. */
export async function assertSameVersion(a: AnyDb, b: AnyDb): Promise<string> {
  const latest = async (db: AnyDb) => {
    const t = await sql<{ t: string | null }>`
      select to_regclass('meta.kysely_migration')::text as t`.execute(db);
    if (!t.rows[0]?.t) return null;
    const r = await sql<{ name: string | null }>`
      select max(name) as name from meta.kysely_migration`.execute(db);
    return r.rows[0]?.name ?? null;
  };
  const [x, y] = await Promise.all([latest(a), latest(b)]);
  if (!x || x !== y)
    throw new Error(`Databases are at different migrations (${x ?? 'none'} and ${y ?? 'none'})`);
  return x;
}

/**
 * Replaces the tenant's rows in the target with the source's. Rows of the tenant
 * already in the target are deleted first (inside the same transaction).
 */
export async function copyTenant(opts: CopyTenantOptions): Promise<CopyTenantReport> {
  const { source, target, tenantId } = opts;
  if (!UUID.test(tenantId)) throw new Error('copyTenant: tenantId must be a UUID');
  const started = Date.now();
  const batch = opts.batchSize ?? 500;
  const log = opts.log ?? (() => undefined);
  await assertSameVersion(source, target);
  const skip = new Set(opts.skipTables ?? []);
  const tables = (await tenantTables(source)).filter((t) => !skip.has(t.name));

  return source
    .transaction()
    .setIsolationLevel('repeatable read')
    .execute(async (src) => {
      await sql`set transaction read only`.execute(src);
      await tenantContext(src, tenantId);
      return target.transaction().execute(async (dst) => {
        await tenantContext(dst, tenantId);
        await sql`set local session_replication_role = replica`.execute(dst);

        let profiles = 0;
        if (opts.profiles !== false) {
          const users = await sql<{ r: unknown }>`
            select jsonb_agg(to_jsonb(u) - 'password_hash') as r
              from identity.user_account u
             where u.id in (select user_id from app.membership where tenant_id = ${tenantId})`.execute(
            src,
          );
          const json = users.rows[0]?.r;
          if (json) {
            const cols = PROFILE_COLUMNS.map(q).join(', ');
            const res = await sql`
              insert into identity.user_account (${sql.raw(cols)}, is_home_region, updated_at)
              select ${sql.raw(cols)}, false, now()
                from jsonb_populate_recordset(null::identity.user_account, ${JSON.stringify(json)}::jsonb)
              on conflict (id) do update
                 set display_name = excluded.display_name, email = excluded.email,
                     phone = excluded.phone, status = excluded.status, updated_at = now()`.execute(
              dst,
            );
            profiles = Number(res.numAffectedRows ?? 0);
          }
        }

        for (const t of tables)
          await sql`delete from ${sql.raw(qualified(t.name))} where tenant_id = ${tenantId}`.execute(
            dst,
          );

        const out: { name: string; rows: number }[] = [];
        let total = 0;
        for (const t of tables) {
          const cols = t.columns.map(q).join(', ');
          let after = '(0,0)';
          let rows = 0;
          for (;;) {
            const page = await sql<{ c: string; r: unknown }>`
              select ctid::text as c, to_jsonb(x) as r
                from ${sql.raw(qualified(t.name))} x
               where tenant_id = ${tenantId} and ctid > ${after}::tid
               order by ctid
               limit ${batch}`.execute(src);
            if (!page.rows.length) break;
            await sql`
              insert into ${sql.raw(qualified(t.name))} (${sql.raw(cols)})
              ${sql.raw(t.identity ? 'overriding system value' : '')}
              select ${sql.raw(cols)}
                from jsonb_populate_recordset(null::${sql.raw(qualified(t.name))}, ${JSON.stringify(page.rows.map((p) => p.r))}::jsonb)`.execute(
              dst,
            );
            rows += page.rows.length;
            after = page.rows[page.rows.length - 1]!.c;
            if (page.rows.length < batch) break;
          }
          for (const [seq, col] of t.sequences)
            await sql`
              select setval(${seq}::regclass, greatest(
                (select coalesce(max(${sql.raw(q(col))}), 0) from ${sql.raw(qualified(t.name))}),
                (select last_value from ${sql.raw(seq)})), true)`.execute(dst);
          if (rows) log(`${t.name}: ${rows}`);
          out.push({ name: t.name, rows });
          total += rows;
        }
        return { tables: out, rows: total, profiles, ms: Date.now() - started };
      });
    });
}

/** Deletes every row of the tenant (after a move, from the old database). */
export async function purgeTenant(db: AnyDb, tenantId: string, keep: string[] = []) {
  if (!UUID.test(tenantId)) throw new Error('purgeTenant: tenantId must be a UUID');
  const tables = (await tenantTables(db)).filter((t) => !keep.includes(t.name));
  return db.transaction().execute(async (trx) => {
    await tenantContext(trx, tenantId);
    await sql`set local session_replication_role = replica`.execute(trx);
    let rows = 0;
    for (const t of tables) {
      const r =
        await sql`delete from ${sql.raw(qualified(t.name))} where tenant_id = ${tenantId}`.execute(
          trx,
        );
      rows += Number(r.numAffectedRows ?? 0);
    }
    return { rows };
  });
}

/** Row counts and content digests per table, for checking a copy (or a dry run). */
export async function compareTenant(
  source: AnyDb,
  target: AnyDb,
  tenantId: string,
  skipTables: string[] = [],
): Promise<TableComparison[]> {
  const tables = (await tenantTables(source)).filter((t) => !skipTables.includes(t.name));
  const measure = (db: AnyDb) =>
    db.transaction().execute(async (trx) => {
      await tenantContext(trx, tenantId);
      const out = new Map<string, { rows: number; digest: string | null }>();
      for (const t of tables) {
        const r = await sql<{ rows: string; digest: string | null }>`
          select count(*) as rows,
                 md5(string_agg(j, E'\\n' order by j)) as digest
            from (select to_jsonb(x)::text as j
                    from ${sql.raw(qualified(t.name))} x
                   where x.tenant_id = ${tenantId}) s`.execute(trx);
        out.set(t.name, { rows: Number(r.rows[0]!.rows), digest: r.rows[0]!.digest });
      }
      return out;
    });
  const [a, b] = [await measure(source), await measure(target)];
  return tables.map((t) => {
    const s = a.get(t.name)!;
    const d = b.get(t.name)!;
    return { name: t.name, source: s, target: d, same: s.rows === d.rows && s.digest === d.digest };
  });
}
