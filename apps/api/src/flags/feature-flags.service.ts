import { Inject, Injectable, Logger } from '@nestjs/common';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';

const TTL_MS = 30_000;

/**
 * Feature flags for a tenant, evaluated by the control plane (per tenant, plan,
 * org type or percentage; ADR 0004) and cached here for 30 seconds. If the
 * control plane cannot be reached, the last known values are used; with none,
 * every flag is off (features fail closed).
 */
@Injectable()
export class FeatureFlags {
  private readonly logger = new Logger('FeatureFlags');
  private readonly cache = new Map<string, { at: number; flags: Record<string, boolean> }>();

  constructor(@Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient) {}

  async all(tenantId: string): Promise<Record<string, boolean>> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.flags;
    try {
      const flags = await this.controlPlane.tenantFlags(tenantId);
      this.cache.set(tenantId, { at: Date.now(), flags });
      return flags;
    } catch (e) {
      this.logger.warn(
        `Using ${hit ? 'cached' : 'default (off)'} flags for ${tenantId}: ${(e as Error).message}`,
      );
      return hit?.flags ?? {};
    }
  }

  async isOn(tenantId: string, key: string): Promise<boolean> {
    return (await this.all(tenantId))[key] === true;
  }
}
