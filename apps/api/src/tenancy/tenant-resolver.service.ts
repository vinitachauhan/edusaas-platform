import { Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppError } from '../common/errors';
import type { TenantInfo } from '../common/request-context';
import { uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { TenantPools } from './tenant-pools.service';

export const TENANT_HEADER = 'x-tenant-id';
const CACHE_MS = 30_000;

/**
 * Finds the tenant a request is for: the X-Tenant-Id header (API clients, the
 * tenant switcher), the subdomain of the Host (school.<TENANT_BASE_DOMAIN>), or a
 * verified custom domain (ADR 0015 section 3). Only tenants that live in this region
 * resolve; others are not found here. The id and subdomain are found in the shared
 * database; the tenant's own row is read from the database it lives in (ADR 0015 section 2).
 */
@Injectable()
export class TenantResolver {
  private readonly cache = new Map<string, { at: number; tenant: TenantInfo | null }>();

  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(TenantPools) private readonly pools: TenantPools,
  ) {}

  /** undefined = the request names no tenant; throws if it names one that is not here. */
  async resolve(req: Request): Promise<TenantInfo | undefined> {
    const header = req.header(TENANT_HEADER);
    if (header) {
      if (!uuid.safeParse(header).success)
        throw new AppError(400, 'invalid_tenant', 'X-Tenant-Id must be a UUID');
      return this.found(await this.lookup('id', header));
    }
    const host = (req.hostname || '').toLowerCase();
    const suffix = `.${this.env.TENANT_BASE_DOMAIN}`;
    if (host.endsWith(suffix)) {
      const sub = host.slice(0, -suffix.length);
      if (sub && !sub.includes('.')) return this.found(await this.lookup('subdomain', sub));
      return undefined;
    }
    // A custom domain: any other host name (not an IP address, not the base domain itself).
    if (/[a-z]/.test(host) && host.includes('.') && host !== this.env.TENANT_BASE_DOMAIN) {
      const t = await this.lookup('domain', host);
      if (t) return this.found(t);
    }
    return undefined;
  }

  /** For background work acting for a member (scheduled reports): null if not here. */
  async byId(tenantId: string): Promise<TenantInfo | null> {
    const t = await this.lookup('id', tenantId);
    return t && t.subscriptionState !== 'deleted' ? t : null;
  }

  private found(t: TenantInfo | null): TenantInfo {
    if (!t || t.subscriptionState === 'deleted')
      throw new AppError(404, 'tenant_not_found', 'Organisation not found');
    return t;
  }

  private async lookup(
    by: 'id' | 'subdomain' | 'domain',
    value: string,
  ): Promise<TenantInfo | null> {
    const key = `${by}:${value}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.tenant;
    const found =
      by === 'domain'
        ? await this.authDb
            .selectFrom('app.tenant_route')
            .select('tenant_id')
            .where('custom_domain', '=', value)
            .where('custom_domain_verified_at', 'is not', null)
            .executeTakeFirst()
        : await this.authDb
            .selectFrom('app.tenant')
            .select('tenant_id')
            .where(by === 'id' ? 'tenant_id' : 'subdomain', '=', value)
            .executeTakeFirst();
    const pool = found ? await this.pools.pool(found.tenant_id) : null;
    const row = !found
      ? undefined
      : await pool!.auth
          .selectFrom('app.tenant')
          .select([
            'tenant_id',
            'name',
            'subdomain',
            'org_type',
            'subscription_state',
            'enabled_modules',
            'timezone',
            'country',
            'currency',
            'plan_key',
            'features',
            'limits',
            'trial_ends_at',
            'upgrade_required',
            'terminology',
          ])
          .where('tenant_id', '=', found.tenant_id)
          .executeTakeFirst();
    const tenant: TenantInfo | null = row
      ? {
          tenantId: row.tenant_id,
          name: row.name,
          subdomain: row.subdomain,
          orgType: row.org_type,
          subscriptionState: row.subscription_state,
          enabledModules: row.enabled_modules,
          timezone: row.timezone,
          country: row.country,
          currency: row.currency,
          planKey: row.plan_key,
          features: row.features,
          limits: row.limits,
          trialEndsAt: row.trial_ends_at,
          upgradeRequired: row.upgrade_required,
          terminology: row.terminology ?? {},
        }
      : null;
    this.cache.set(key, { at: Date.now(), tenant });
    return tenant;
  }

  /** Call after changing a tenant (state, modules) so this instance stops serving the old copy. */
  invalidate(tenantId: string, subdomain?: string): void {
    this.cache.delete(`id:${tenantId}`);
    if (subdomain) this.cache.delete(`subdomain:${subdomain}`);
    for (const [k, v] of this.cache)
      if (k.startsWith('domain:') && (!v.tenant || v.tenant.tenantId === tenantId))
        this.cache.delete(k);
    this.pools.invalidate(tenantId);
  }
}
