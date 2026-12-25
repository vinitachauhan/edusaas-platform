import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { type TenantContext, withTenant } from '@edusaas/db';
import { AppError } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { APP_DB, AUTH_DB, createRegionDb, type RegionDb } from '../infra/database';
import type { TenantTrx } from './tenant-db.service';

const CACHE_MS = 30_000;

export interface TenantRoute {
  /** null: the shared regional database. */
  databaseKey: string | null;
  /** Requests are read-only while a move or restore runs. */
  maintenance: boolean;
  customDomain: string | null;
  customDomainVerified: boolean;
}

export interface Pool {
  /** null for the shared database. */
  key: string | null;
  app: RegionDb;
  auth: RegionDb;
}

const SHARED_ROUTE: TenantRoute = {
  databaseKey: null,
  maintenance: false,
  customDomain: null,
  customDomainVerified: false,
};

/**
 * Where each tenant's data lives (ADR 0015 section 2). Most tenants share the
 * regional database; an Enterprise tenant may have its own. The route is read
 * from app.tenant_route in the shared database and cached for 30 seconds; the
 * operator tooling puts a tenant in maintenance before a move, so a stale route
 * can only ever see a read-only tenant, never write to the old place.
 */
@Injectable()
export class TenantPools implements OnApplicationShutdown {
  private readonly logger = new Logger('TenantPools');
  private readonly dedicated = new Map<string, Pool>();
  private readonly routes = new Map<string, { at: number; route: TenantRoute }>();
  readonly shared: Pool;

  constructor(
    @Inject(API_ENV) env: ApiEnv,
    @Inject(APP_DB) appDb: RegionDb,
    @Inject(AUTH_DB) authDb: RegionDb,
  ) {
    this.shared = { key: null, app: appDb, auth: authDb };
    for (const [key, urls] of Object.entries(env.DEDICATED_DATABASES)) {
      this.dedicated.set(key, {
        key,
        app: createRegionDb(urls.app, `edusaas-api-${env.REGION}-${key}`, env.DATABASE_POOL_MAX),
        auth: createRegionDb(
          urls.auth,
          `edusaas-api-auth-${env.REGION}-${key}`,
          env.DATABASE_POOL_MAX,
        ),
      });
    }
  }

  async onApplicationShutdown() {
    await Promise.allSettled(
      [...this.dedicated.values()].flatMap((p) => [p.app.destroy(), p.auth.destroy()]),
    );
  }

  /** The shared database first, then each dedicated one. */
  all(): Pool[] {
    return [this.shared, ...this.dedicated.values()];
  }

  async route(tenantId: string): Promise<TenantRoute> {
    const hit = this.routes.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.route;
    const row = await this.shared.auth
      .selectFrom('app.tenant_route')
      .select(['database_key', 'maintenance', 'custom_domain', 'custom_domain_verified_at'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    const route: TenantRoute = row
      ? {
          databaseKey: row.database_key,
          maintenance: row.maintenance,
          customDomain: row.custom_domain,
          customDomainVerified: !!row.custom_domain_verified_at,
        }
      : SHARED_ROUTE;
    this.routes.set(tenantId, { at: Date.now(), route });
    return route;
  }

  /** The tenant's databases. Throws 503 if its database is not configured here. */
  async pool(tenantId: string): Promise<Pool> {
    return this.poolFor(await this.route(tenantId));
  }

  poolFor(route: TenantRoute): Pool {
    if (!route.databaseKey) return this.shared;
    const p = this.dedicated.get(route.databaseKey);
    if (!p) {
      this.logger.error(`Dedicated database "${route.databaseKey}" is not configured`);
      throw new AppError(503, 'tenant_unavailable', 'This organisation is temporarily unavailable');
    }
    return p;
  }

  /** withTenant() on the tenant's database; read-only while it is in maintenance. */
  async withTenant<T>(ctx: TenantContext, fn: (trx: TenantTrx) => Promise<T>): Promise<T> {
    const route = await this.route(ctx.tenantId);
    return withTenant(
      this.poolFor(route).app,
      { ...ctx, readOnly: ctx.readOnly || route.maintenance },
      fn,
    );
  }

  /**
   * Tenants with work in any database, for the sweepers. A query runs on every
   * database; a tenant found in a database it no longer lives in (left behind by
   * a move, before the purge) is skipped.
   */
  async tenantsWithWork(query: (db: RegionDb) => Promise<string[]>): Promise<string[]> {
    const out: string[] = [];
    for (const p of this.all()) {
      let ids: string[];
      try {
        ids = await query(p.app);
      } catch (e) {
        this.logger.error(`Sweep query failed on ${p.key ?? 'shared'}: ${(e as Error).message}`);
        continue;
      }
      for (const id of ids) {
        const r = await this.route(id);
        if ((r.databaseKey ?? null) === p.key && !out.includes(id)) out.push(id);
      }
    }
    return out;
  }

  /** Call after the operator tooling changes a route (tests, and the internal invalidate call). */
  invalidate(tenantId?: string) {
    if (tenantId) this.routes.delete(tenantId);
    else this.routes.clear();
  }

  /**
   * Copies members' profiles (never credentials) into the tenant's dedicated
   * database, before a membership row there refers to them.
   */
  async mirrorProfiles(tenantId: string, userIds: string[]) {
    const p = await this.pool(tenantId);
    if (!p.key || !userIds.length) return;
    const rows = await this.shared.auth
      .selectFrom('identity.user_account')
      .select(['id', 'person_id', 'display_name', 'email', 'phone', 'status'])
      .where('id', 'in', userIds)
      .execute();
    for (const r of rows)
      await p.auth
        .insertInto('identity.user_account')
        .values({ ...r, is_home_region: false, updated_at: new Date() })
        .onConflict((oc) =>
          oc.column('id').doUpdateSet({
            display_name: r.display_name,
            email: r.email,
            phone: r.phone,
            status: r.status,
            updated_at: new Date(),
          }),
        )
        .execute();
  }

  /** After a profile change in the shared database: refresh the copies that exist. */
  async refreshProfile(userId: string) {
    if (!this.dedicated.size) return;
    const r = await this.shared.auth
      .selectFrom('identity.user_account')
      .select(['display_name', 'email', 'phone', 'status'])
      .where('id', '=', userId)
      .executeTakeFirst();
    if (!r) return;
    for (const p of this.dedicated.values()) {
      try {
        await p.auth
          .updateTable('identity.user_account')
          .set({ ...r, updated_at: new Date() })
          .where('id', '=', userId)
          .execute();
      } catch (e) {
        this.logger.error(`Profile refresh failed on ${p.key}: ${(e as Error).message}`);
      }
    }
  }
}
