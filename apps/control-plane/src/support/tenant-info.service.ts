import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { RegionClient, type Region } from '../infra/region.client';

export interface TenantSnapshot {
  tenantId: string;
  region: Region;
  name: string;
  planKey: string | null;
  country: string | null;
  timezone: string;
  orgType: string;
  status: string;
  subscriptionState: string | null;
}

export interface RegionSupportSummary {
  tenantId: string;
  name: string;
  timezone: string;
  country: string;
  members: number;
  staff: number;
  owner: { name: string } | null;
}

export interface SupportMembership {
  tenantId: string;
  tenantName: string;
  userId: string;
  name: string;
  email: string | null;
  phone: string | null;
  roles: string[];
  canContact: boolean;
}

const COUNTRY_TZ: Record<string, string> = { IN: 'Asia/Kolkata', US: 'America/New_York' };

/** Directory facts plus what only the region knows (timezone, people). */
@Injectable()
export class TenantInfoService {
  private readonly logger = new Logger('TenantInfo');
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly regions: RegionClient,
  ) {}

  async directory(tenantId: string) {
    return this.db
      .selectFrom('platform.tenant_directory')
      .select([
        'tenant_id',
        'region',
        'name',
        'plan_key',
        'country',
        'org_type',
        'status',
        'subscription_state',
        'subdomain',
        'is_demo',
      ])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
  }

  async summary(region: Region, tenantId: string): Promise<RegionSupportSummary | null> {
    try {
      return await this.regions.call<RegionSupportSummary>(
        region,
        'GET',
        `/internal/v1/platform/tenants/${tenantId}/support-summary`,
      );
    } catch (e) {
      this.logger.warn(`Support summary for ${tenantId} unavailable: ${(e as Error).message}`);
      return null;
    }
  }

  /** For a ticket: the tenant's name, plan, country and timezone at the time. */
  async snapshot(tenantId: string): Promise<TenantSnapshot | null> {
    const d = await this.directory(tenantId);
    if (!d) return null;
    const region = d.region;
    const s = await this.summary(region, tenantId);
    return {
      tenantId,
      region,
      name: s?.name ?? d.name ?? d.subdomain,
      planKey: d.plan_key,
      country: s?.country ?? d.country,
      timezone: s?.timezone ?? COUNTRY_TZ[d.country ?? ''] ?? 'Asia/Kolkata',
      orgType: d.org_type,
      status: d.status,
      subscriptionState: d.subscription_state,
    };
  }

  /** The tenants a person belongs to in every region they have an account in. */
  async memberships(personId: string): Promise<Array<SupportMembership & { region: Region }>> {
    const regions = await this.db
      .selectFrom('platform.person_region')
      .select('region')
      .where('person_id', '=', personId)
      .execute();
    const out: Array<SupportMembership & { region: Region }> = [];
    for (const { region } of regions) {
      if (!this.regions.isKnown(region)) continue;
      try {
        const r = await this.regions.call<{ memberships: SupportMembership[] }>(
          region,
          'GET',
          `/internal/v1/platform/support/people/${personId}`,
        );
        out.push(...r.memberships.map((m) => ({ ...m, region })));
      } catch (e) {
        this.logger.warn(`Memberships in ${region} unavailable: ${(e as Error).message}`);
      }
    }
    return out;
  }
}
