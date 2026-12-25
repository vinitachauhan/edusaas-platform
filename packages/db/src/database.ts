import { Kysely, PostgresDialect, sql, type Transaction } from 'kysely';
import pg from 'pg';

/**
 * Database type map. Generated with kysely-codegen from Phase 1 on.
 * Schemas: `platform` = control-plane tables (no tenant_id);
 *          `app`      = tenant tables (tenant_id + RLS, enforced by checkRls);
 *          `meta`     = migration bookkeeping.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Database {}

export interface CreateDbOptions {
  connectionString: string;
  maxConnections?: number;
  applicationName?: string;
  /**
   * Return `date` columns as 'YYYY-MM-DD' text instead of a JS Date at local midnight,
   * which shifts the day in some timezones. Region databases use it (ADR 0007).
   */
  datesAsText?: boolean;
}

const DATE_OID = 1082;

export function createDb<DB = Database>(opts: CreateDbOptions): Kysely<DB> {
  const pool = new pg.Pool({
    connectionString: opts.connectionString,
    max: opts.maxConnections ?? 10,
    application_name: opts.applicationName ?? 'edusaas',
    ...(opts.datesAsText
      ? {
          types: {
            getTypeParser: ((oid: number, format?: 'text' | 'binary') =>
              oid === DATE_OID && format !== 'binary'
                ? (v: string) => v
                : pg.types.getTypeParser(oid, format)) as typeof pg.types.getTypeParser,
          },
        }
      : {}),
  });
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

export interface TenantContext {
  tenantId: string;
  userId?: string | null;
  /** Who is acting: a tenant user, platform staff impersonating, or the system (jobs). */
  actorType: 'user' | 'impersonation' | 'system' | 'platform' | 'device' | 'api_key';
  /** A read-only transaction: any write fails with SQLSTATE 25006 (tenant maintenance, ADR 0015). */
  readOnly?: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Run `fn` in a transaction bound to one tenant. Settings are transaction-local
 * (set_config(..., true)), so they can never leak to another request through the
 * connection pool. RLS policies read app.tenant_id via app.current_tenant_id().
 */
export async function withTenant<DB, T>(
  db: Kysely<DB>,
  ctx: TenantContext,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  if (!UUID.test(ctx.tenantId)) throw new Error('withTenant: tenantId must be a UUID');
  return db.transaction().execute(async (trx) => {
    if (ctx.readOnly) await sql`set transaction read only`.execute(trx);
    await sql`select
        set_config('app.tenant_id', ${ctx.tenantId}, true),
        set_config('app.user_id', ${ctx.userId ?? ''}, true),
        set_config('app.actor_type', ${ctx.actorType}, true)`.execute(trx);
    return fn(trx);
  });
}
