import { type Kysely } from 'kysely';
import { createDb, type RegionDatabase } from '@edusaas/db';

/** Tenant requests: edusaas_app, always inside withTenant(). */
export const APP_DB = Symbol('APP_DB');
/** Identity service: edusaas_auth (sessions, credentials, tenant routing). */
export const AUTH_DB = Symbol('AUTH_DB');

export type RegionDb = Kysely<RegionDatabase>;

/** `max`: connections per pool (DATABASE_POOL_MAX); each task holds an app and an auth pool. */
export function createRegionDb(url: string, name: string, max = 10): RegionDb {
  return createDb<RegionDatabase>({
    connectionString: url,
    applicationName: name,
    maxConnections: max,
    datesAsText: true,
  });
}
