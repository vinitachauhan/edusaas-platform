import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { localDate } from '@edusaas/domain';
import { API_ENV, type ApiEnv } from '../env';
import { NotificationsService } from '../notifications/notifications.service';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { CanteenMoneyService } from './canteen-money.service';
import { closeMenu } from './canteen.controller';

/**
 * The canteen clock (ADR 0016 section 5): per organisation, closes menus of past days
 * (uncollected pre-orders are charged or refunded) and writes the day's wallet balance
 * check. Both steps are idempotent, so the tick can run as often as it likes.
 */
@Injectable()
export class CanteenClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('CanteenClock');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly db: TenantDb,
    private readonly money: CanteenMoneyService,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.CANTEEN_TICK_SECONDS > 0) {
      this.timer = setInterval(() => {
        if (!this.running) this.running = this.tick().finally(() => (this.running = null));
      }, this.env.CANTEEN_TICK_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async tick(now = new Date()) {
    // Menus dated before today anywhere in the world: each tenant then uses its own day.
    const before = localDate(new Date(now.getTime() + 14 * 3_600_000), 'UTC');
    const tenants = await this.pools.tenantsWithWork(async (db) =>
      (
        await sql<{ tenant_id: string }>`
          select tenant_id from app.canteen_tick_tenants(${before}::date)`.execute(db)
      ).rows.map((r) => r.tenant_id),
    );
    const out = { tenants: 0, closed: 0, checks: 0, unbalanced: 0, failed: 0 };
    for (const tenantId of tenants) {
      try {
        const r = await this.db.runAsSystem(tenantId, async (trx) => {
          const t = await trx
            .selectFrom('app.tenant')
            .select(['timezone', 'currency'])
            .where('tenant_id', '=', tenantId)
            .executeTakeFirstOrThrow();
          const today = localDate(now, t.timezone);
          const menus = await trx
            .selectFrom('app.canteen_menu')
            .select('id')
            .where('closed_at', 'is', null)
            .where('menu_date', '<', today)
            .execute();
          for (const m of menus)
            await closeMenu(trx, this.money, m.id, { today, userId: null, currency: t.currency });
          const checks = await this.money.balanceCheck(trx, tenantId, today);
          return { closed: menus.length, checks };
        });
        out.tenants++;
        out.closed += r.closed;
        out.checks += r.checks.length;
        for (const c of r.checks)
          if (!c.balanced) {
            out.unbalanced++;
            this.logger.error(
              `Canteen wallets do not balance for ${tenantId} (${c.currency}): wallets ${c.walletsMinor}, entries ${c.entriesMinor}, ledger ${c.ledgerMinor}`,
            );
          }
        this.notifications.kick(tenantId);
      } catch (e) {
        out.failed++;
        this.logger.error(`Canteen tick failed for ${tenantId}: ${(e as Error).message}`);
      }
    }
    return out;
  }
}
