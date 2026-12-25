import { type Kysely, sql } from 'kysely';
import {
  compareTenant,
  copyTenant,
  type CopyTenantReport,
  purgeTenant,
  type TableComparison,
} from './tenant-copy';

/**
 * Operator procedures on one tenant (ADR 0015 sections 2 and 4), used by the
 * tenant:move and tenant:restore scripts and by the integration tests. All
 * connections are the owner role.
 *
 * Both follow the same shape: maintenance on (requests become read-only), wait
 * for every API instance's route cache to see it, copy in one transaction, check
 * every table's row count and digest, switch, maintenance off.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDb = Kysely<any>;

/** API instances cache routes for 30 seconds; wait a little longer. */
export const ROUTE_CACHE_WAIT_MS = 35_000;

export interface TenantRouteRow {
  database_key: string | null;
  maintenance: boolean;
}

export async function readRoute(routing: AnyDb, tenantId: string): Promise<TenantRouteRow> {
  const r = await sql<TenantRouteRow>`
    select database_key, maintenance from app.tenant_route where tenant_id = ${tenantId}`.execute(
    routing,
  );
  return r.rows[0] ?? { database_key: null, maintenance: false };
}

export async function setRoute(
  routing: AnyDb,
  tenantId: string,
  change: Partial<TenantRouteRow>,
): Promise<void> {
  const now = await readRoute(routing, tenantId);
  const next = { ...now, ...change };
  await sql`
    insert into app.tenant_route (tenant_id, database_key, maintenance)
    values (${tenantId}, ${next.database_key}, ${next.maintenance})
    on conflict (tenant_id) do update
      set database_key = excluded.database_key, maintenance = excluded.maintenance,
          updated_at = now()`.execute(routing);
}

interface OpsCommon {
  tenantId: string;
  /** The shared regional database (where app.tenant_route lives). */
  routing: AnyDb;
  /** Default ROUTE_CACHE_WAIT_MS; tests pass 0 and clear the API caches themselves. */
  waitMs?: number;
  /** Called after each route change (tests invalidate the API's caches here). */
  onRouteChange?: () => void | Promise<void>;
  log?: (line: string) => void;
}

export interface MoveTenantOptions extends OpsCommon {
  /** Where the tenant lives now (the shared database, or its current dedicated one). */
  source: AnyDb;
  /** The database to move it to. */
  target: AnyDb;
  /** The target's key in DEDICATED_DATABASES, or null to move back to the shared database. */
  targetKey: string | null;
  /** Report only: copy nothing. */
  dryRun?: boolean;
  /** Delete the tenant's rows from the source once the switch is done. */
  purgeSource?: boolean;
}

export interface MoveReport {
  copy?: CopyTenantReport;
  check: TableComparison[];
  switched: boolean;
  purged?: number;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function step(o: OpsCommon, change: Partial<TenantRouteRow>, why: string) {
  await setRoute(o.routing, o.tenantId, change);
  o.log?.(why);
  await o.onRouteChange?.();
  const ms = o.waitMs ?? ROUTE_CACHE_WAIT_MS;
  if (ms > 0) {
    o.log?.(`waiting ${Math.round(ms / 1000)} s for route caches`);
    await wait(ms);
  }
}

/** Moves a tenant into (or out of) a dedicated database. */
export async function moveTenant(o: MoveTenantOptions): Promise<MoveReport> {
  const before = await readRoute(o.routing, o.tenantId);
  if (before.maintenance) throw new Error('The tenant is already in maintenance');
  if (before.database_key === o.targetKey) throw new Error('The tenant already lives there');
  if (o.dryRun) {
    const check = await compareTenant(o.source, o.target, o.tenantId);
    return { check, switched: false };
  }
  await step(o, { maintenance: true }, 'maintenance on: requests are read-only');
  try {
    const copy = await copyTenant({
      source: o.source,
      target: o.target,
      tenantId: o.tenantId,
      log: o.log,
    });
    const check = await compareTenant(o.source, o.target, o.tenantId);
    const bad = check.filter((c) => !c.same);
    if (bad.length) throw new Error(`Copy check failed for ${bad.map((b) => b.name).join(', ')}`);
    o.log?.(`copied ${copy.rows} rows in ${copy.tables.length} tables, all match`);
    await step(
      o,
      { database_key: o.targetKey, maintenance: false },
      `switched to ${o.targetKey ?? 'shared'}`,
    );
    let purged: number | undefined;
    // The shared app.tenant row stays: it resolves the id and subdomain to the route.
    if (o.purgeSource) purged = (await purgeTenant(o.source, o.tenantId, ['app.tenant'])).rows;
    return { copy, check, switched: true, purged };
  } catch (e) {
    // Nothing switched: the tenant stays where it was; let it write again.
    await setRoute(o.routing, o.tenantId, { maintenance: false });
    await o.onRouteChange?.();
    throw e;
  }
}

export interface RestoreTenantOptions extends OpsCommon {
  /** A point-in-time copy of the database the tenant lives in (restored from backups). */
  from: AnyDb;
  /** The live database the tenant lives in. */
  to: AnyDb;
  /** Report the differences only. */
  dryRun?: boolean;
  /**
   * Also restore app.tenant (plan, state, settings). Off by default: the live row
   * carries billing and entitlement state the control plane owns.
   */
  includeTenantRow?: boolean;
}

export interface RestoreReport {
  diff: TableComparison[];
  copy?: CopyTenantReport;
  check?: TableComparison[];
}

/** Replaces one tenant's live data with its rows from a point-in-time copy. */
export async function restoreTenant(o: RestoreTenantOptions): Promise<RestoreReport> {
  const skip = o.includeTenantRow ? [] : ['app.tenant'];
  const diff = await compareTenant(o.from, o.to, o.tenantId, skip);
  if (o.dryRun) return { diff };
  const before = await readRoute(o.routing, o.tenantId);
  if (before.maintenance) throw new Error('The tenant is already in maintenance');
  await step(o, { maintenance: true }, 'maintenance on: requests are read-only');
  try {
    const copy = await copyTenant({
      source: o.from,
      target: o.to,
      tenantId: o.tenantId,
      skipTables: skip,
      profiles: false,
      log: o.log,
    });
    const check = await compareTenant(o.from, o.to, o.tenantId, skip);
    const bad = check.filter((c) => !c.same);
    if (bad.length)
      throw new Error(`Restore check failed for ${bad.map((b) => b.name).join(', ')}`);
    return { diff, copy, check };
  } finally {
    await setRoute(o.routing, o.tenantId, { maintenance: false });
    o.log?.('maintenance off');
    await o.onRouteChange?.();
  }
}
