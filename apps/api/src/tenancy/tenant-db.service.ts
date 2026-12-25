import { Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { type RegionDatabase, type TenantContext } from '@edusaas/db';
import { requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { TenantPools } from './tenant-pools.service';

export type TenantTrx = Transaction<RegionDatabase>;

/**
 * Runs work for the current request inside its tenant's RLS transaction, on the
 * database the tenant lives in (shared or dedicated, ADR 0015 section 2).
 */
@Injectable()
export class TenantDb {
  constructor(@Inject(TenantPools) private readonly pools: TenantPools) {}

  run<T>(ctx: RequestContext, fn: (trx: TenantTrx) => Promise<T>): Promise<T> {
    const session = requireSession(ctx);
    return this.pools.withTenant(
      {
        tenantId: requireTenant(ctx).tenantId,
        userId: session.userId,
        // Staff acting as this user: every audit entry says so (ADR 0004); likewise a device (ADR 0014).
        actorType: session.device
          ? 'device'
          : session.apiKey
            ? 'api_key'
            : session.impersonation
              ? 'impersonation'
              : 'user',
      },
      fn,
    );
  }

  /** For system work with no signed-in user (provisioning, jobs). */
  runAsSystem<T>(tenantId: string, fn: (trx: TenantTrx) => Promise<T>): Promise<T> {
    return this.pools.withTenant({ tenantId, actorType: 'system' }, fn);
  }

  /** Platform staff actions from the console (suspend, reactivate, impersonation start/end). */
  runAsPlatform<T>(tenantId: string, fn: (trx: TenantTrx) => Promise<T>): Promise<T> {
    return this.pools.withTenant({ tenantId, actorType: 'platform' } satisfies TenantContext, fn);
  }
}
