import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { API_ENV, type ApiEnv } from '../env';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { LiveHub } from './live-hub';

/** Bus positions are kept this long (ADR 0014 section 2). */
export const POSITION_RETENTION_DAYS = 30;
/** A trip nobody ended is closed after this long. */
export const TRIP_TIMEOUT_HOURS = 12;

/**
 * The transport clock: per organisation and tick, closes trips left running and deletes
 * bus positions past retention. Both steps are idempotent.
 */
@Injectable()
export class TransportClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('TransportClock');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly db: TenantDb,
    @Inject(LiveHub) private readonly hub: LiveHub,
  ) {}

  onApplicationBootstrap() {
    if (this.env.TRANSPORT_TICK_SECONDS > 0) {
      this.timer = setInterval(() => {
        if (!this.running) this.running = this.tick().finally(() => (this.running = null));
      }, this.env.TRANSPORT_TICK_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async tick(now = new Date()) {
    const positionsBefore = new Date(now.getTime() - POSITION_RETENTION_DAYS * 86_400_000);
    const tripsBefore = new Date(now.getTime() - TRIP_TIMEOUT_HOURS * 3_600_000);
    // Every database: the shared one and each dedicated one (ADR 0015 section 2).
    const rows = {
      rows: (
        await this.pools.tenantsWithWork(async (db) =>
          (
            await sql<{ tenant_id: string }>`
              select tenant_id from app.transport_tick_tenants(${positionsBefore}, ${tripsBefore})`.execute(
              db,
            )
          ).rows.map((r) => r.tenant_id),
        )
      ).map((tenant_id) => ({ tenant_id })),
    };
    const out = { tenants: 0, closed: 0, pruned: 0, failed: 0 };
    for (const { tenant_id } of rows.rows) {
      try {
        const r = await this.db.runAsSystem(tenant_id, async (trx) => {
          const closed = await trx
            .updateTable('app.trip')
            .set({ status: 'completed', ended_at: now })
            .where('status', '=', 'running')
            .where('started_at', '<', tripsBefore)
            .returning('id')
            .execute();
          const pruned = await trx
            .deleteFrom('app.trip_position')
            .where('received_at', '<', positionsBefore)
            .executeTakeFirst();
          return { closed, pruned: Number(pruned.numDeletedRows) };
        });
        for (const t of r.closed)
          this.hub.publish(tenant_id, {
            type: 'status',
            tripId: t.id,
            status: 'completed',
            at: now.toISOString(),
          });
        out.tenants++;
        out.closed += r.closed.length;
        out.pruned += r.pruned;
      } catch (e) {
        out.failed++;
        this.logger.error(`Transport tick failed for ${tenant_id}: ${(e as Error).message}`);
      }
    }
    return out;
  }
}
