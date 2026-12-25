import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { addDays, reminderStage } from '@edusaas/domain';
import { API_ENV, type ApiEnv } from '../env';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { FeeEventsService, type TenantBasics } from './fee-events.service';
import { FeesService, formatMoney, n, owed } from './fees.service';

/**
 * The fees clock (ADR 0010 §3, §7, §9): once per tick and per organisation it levies
 * earned fines, queues due-date reminders (deduplicated per invoice and stage, so a
 * repeated tick never sends twice) and reconciles yesterday for every active gateway
 * account. Each organisation runs in its own transactions, so one failure stops nobody else.
 */
@Injectable()
export class FeesClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('FeesClock');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly db: TenantDb,
    private readonly fees: FeesService,
    private readonly events: FeeEventsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.FEES_TICK_SECONDS > 0) {
      this.timer = setInterval(() => {
        if (!this.running) this.running = this.tick().finally(() => (this.running = null));
      }, this.env.FEES_TICK_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  /** One pass over every organisation with fee activity. */
  async tick(opts: { today?: string; reconcile?: boolean } = {}) {
    // Every database: the shared one and each dedicated one (ADR 0015 section 2).
    const rows = {
      rows: (
        await this.pools.tenantsWithWork(async (db) =>
          (
            await sql<{ tenant_id: string }>`select tenant_id from app.fee_tick_tenants()`.execute(
              db,
            )
          ).rows.map((r) => r.tenant_id),
        )
      ).map((tenant_id) => ({ tenant_id })),
    };
    const out = { tenants: 0, fines: 0, reminders: 0, reconciled: 0, failed: 0 };
    for (const { tenant_id } of rows.rows) {
      try {
        const r = await this.tickTenant(tenant_id, opts);
        out.tenants++;
        out.fines += r.fines;
        out.reminders += r.reminders;
        out.reconciled += r.reconciled;
      } catch (e) {
        out.failed++;
        this.logger.error(`Fees tick failed for ${tenant_id}: ${(e as Error).message}`);
      }
    }
    return out;
  }

  async tickTenant(tenantId: string, opts: { today?: string; reconcile?: boolean } = {}) {
    const { t, fines, reminders, accounts } = await this.db.runAsSystem(tenantId, async (trx) => {
      const t = await this.events.tenant(trx, tenantId);
      const today = opts.today ?? this.fees.today(t.timezone);
      const invoices = await trx
        .selectFrom('app.fee_invoice')
        .selectAll()
        .where('status', 'in', ['open', 'partly_paid'])
        .where('due_on', '<', today)
        .where('structure_id', 'is not', null)
        .execute();
      const fines = await this.fees.levyFines(trx, tenantId, invoices, today, null);
      const reminders = await this.sendReminders(trx, t, today);
      const accounts = await trx
        .selectFrom('app.gateway_account')
        .select('id')
        .where('status', '=', 'active')
        .execute();
      return { t, fines, reminders, accounts };
    });
    this.fees.kick(tenantId);
    let reconciled = 0;
    if (opts.reconcile !== false) {
      const day = opts.today ? addDays(opts.today, -1) : this.events.yesterday(t.timezone);
      for (const a of accounts) {
        try {
          await this.events.reconcile(tenantId, a.id, day, null);
          reconciled++;
        } catch (e) {
          this.logger.warn(`Reconciliation of ${a.id} for ${day} failed: ${(e as Error).message}`);
        }
      }
    }
    return { fines, reminders, reconciled };
  }

  /**
   * Queues reminders for open invoices whose due date is at a reminder offset today,
   * or (with `force`) for every overdue invoice of the given students, deduplicated per day.
   */
  async sendReminders(
    trx: TenantTrx,
    t: TenantBasics,
    today: string,
    force?: { studentIds: string[] } | null,
  ) {
    const s = await this.fees.settings(trx);
    if (!s.remindersEnabled && !force) return 0;
    let q = trx
      .selectFrom('app.fee_invoice as i')
      .innerJoin('app.student as st', 'st.id', 'i.student_id')
      .selectAll('i')
      .where('i.status', 'in', ['open', 'partly_paid'])
      .where('st.status', '=', 'active');
    if (force) {
      if (!force.studentIds.length) return 0;
      q = q.where('i.student_id', 'in', force.studentIds).where('i.due_on', '<=', today);
    }
    const invoices = await q.execute();
    const items = [];
    for (const i of invoices) {
      const stage = force ? `now:${today}` : reminderStage(i.due_on, today, s.reminderOffsets);
      if (stage === null) continue;
      const o = owed(i);
      const due = o.principal + o.fine;
      if (due <= 0) continue;
      items.push({
        studentId: i.student_id,
        kind: 'fee_reminder' as const,
        params: {
          organisation: t.name,
          title: i.title,
          amount: formatMoney(due, i.currency),
          dueOn: i.due_on,
          overdue: n(i.fine_minor) > 0 || i.due_on < today ? 'yes' : 'no',
        },
        dedupeKey: `feerem:${i.id}:${stage}`,
        channels: s.reminderChannels,
      });
    }
    return this.fees.notifyGuardians(trx, t.tenantId, items);
  }
}
