import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { exceedsLimit } from '@edusaas/entitlements';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { RegionClient } from '../infra/region.client';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { CatalogueService } from './catalogue.service';
import { BillingNotifier, EntitlementsPusher } from './effects.service';
import { FxService, isoDate } from './fx.service';
import { BILLING_CLOCK, type BillingClock } from './infra';
import { CreditGrantsService } from './credits.service';
import { SubscriptionsService } from './subscriptions.service';

/** Arbitrary but fixed: one billing clock across control-plane instances. */
const LOCK_KEY = 4_400_003;
const ACTIVE_STATES = [
  'trialing',
  'complimentary',
  'active',
  'past_due',
  'read_only',
  'cancelled',
] as const;

export interface TickReport {
  ran: boolean;
  advanced: Record<string, string[]>;
  daily: string[];
}

/**
 * The billing clock (ADR 0005 §4). Each tick, under a PostgreSQL advisory lock:
 * lifecycle steps for every live subscription, trial reminders, and once a day the
 * FX import, nightly metering and the entitlements reconcile.
 */
@Injectable()
export class BillingClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('BillingClock');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly subscriptions: SubscriptionsService,
    private readonly catalogue: CatalogueService,
    private readonly fx: FxService,
    private readonly pusher: EntitlementsPusher,
    private readonly notifier: BillingNotifier,
    private readonly regions: RegionClient,
    private readonly credits: CreditGrantsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.BILLING_TICK_SECONDS > 0)
      this.timer = setInterval(
        () => void this.tick().catch((e: Error) => this.logger.error(e.stack ?? e.message)),
        this.env.BILLING_TICK_SECONDS * 1000,
      );
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = this.clock.now(), opts: { daily?: boolean } = {}): Promise<TickReport> {
    if (this.running) return { ran: false, advanced: {}, daily: [] };
    this.running = true;
    try {
      return await this.db.connection().execute(async (conn) => {
        const { rows } = await sql<{
          ok: boolean;
        }>`select pg_try_advisory_lock(${LOCK_KEY}) as ok`.execute(conn);
        if (!rows[0]?.ok) return { ran: false, advanced: {}, daily: [] };
        try {
          const report: TickReport = { ran: true, advanced: {}, daily: [] };
          const subs = await this.db
            .selectFrom('platform.subscription')
            .select('tenant_id')
            .where('state', 'in', [...ACTIVE_STATES])
            .execute();
          for (const s of subs) {
            try {
              const steps = await this.subscriptions.advance(s.tenant_id, now);
              if (steps.length) report.advanced[s.tenant_id] = steps;
            } catch (e) {
              this.logger.error(`Lifecycle for ${s.tenant_id} failed: ${(e as Error).message}`);
            }
          }
          await this.trialReminders(now);
          // Credit grants a region did not confirm yet (ADR 0011 §5).
          await this.credits
            .push()
            .catch((e: Error) => this.logger.error(`Credit push failed: ${e.message}`));
          if (opts.daily ?? true) report.daily = await this.daily(now, opts.daily === true);
          return report;
        } finally {
          await sql`select pg_advisory_unlock(${LOCK_KEY})`.execute(conn);
        }
      });
    } finally {
      this.running = false;
    }
  }

  private async trialReminders(now: Date) {
    const { trialReminderDays } = await this.catalogue.settings();
    const soon = new Date(now.getTime() + trialReminderDays * 86_400_000);
    const due = await this.db
      .selectFrom('platform.subscription')
      .select(['tenant_id', 'trial_ends_at'])
      .where('state', '=', 'trialing')
      .where('trial_ends_at', '<=', soon)
      .where('trial_ends_at', '>', now)
      .execute();
    for (const d of due)
      await this.notifier.notify(d.tenant_id, 'trial_ending', d.trial_ends_at!.toISOString(), {
        endsOn: isoDate(d.trial_ends_at!),
      });
  }

  /** Once per UTC day each (or every time when forced, for tests and "run now"). */
  private async daily(now: Date, force: boolean): Promise<string[]> {
    const ran: string[] = [];
    for (const job of ['fx_import', 'metering', 'reconcile'] as const) {
      const today = isoDate(now);
      if (!force) {
        const claimed = await this.db
          .insertInto('platform.billing_job')
          .values({ name: job, last_run_on: today, last_run_at: now })
          .onConflict((oc) =>
            oc
              .column('name')
              .doUpdateSet({ last_run_on: today, last_run_at: now })
              .where('platform.billing_job.last_run_on', '<', sql<Date>`${today}::date`),
          )
          .executeTakeFirst();
        if (Number(claimed.numInsertedOrUpdatedRows ?? 0) === 0) continue;
      }
      try {
        if (job === 'fx_import') await this.fx.importDaily();
        if (job === 'metering') await this.meter(now);
        if (job === 'reconcile') await this.reconcile(now);
        ran.push(job);
      } catch (e) {
        this.logger.error(`${job} failed: ${(e as Error).message}`);
      }
    }
    return ran;
  }

  /** Nightly usage (Q1): snapshot, and an upgrade prompt after N nights over the plan cap. */
  async meter(now: Date) {
    const { overCapNights } = await this.catalogue.settings();
    const today = isoDate(now);
    const subs = await this.db
      .selectFrom('platform.subscription as s')
      .innerJoin('platform.billing_account as a', 'a.tenant_id', 's.tenant_id')
      .select([
        's.id',
        's.tenant_id',
        's.plan_key',
        's.over_cap_since',
        's.upgrade_prompted_at',
        'a.region',
      ])
      .where('s.state', '<>', 'deleted')
      .execute();
    for (const s of subs) {
      let u: { activeStudents: number; staff: number; branches: number };
      try {
        u = await this.regions.call(
          s.region,
          'GET',
          `/internal/v1/platform/tenants/${s.tenant_id}/usage`,
        );
      } catch (e) {
        this.logger.warn(`Usage for ${s.tenant_id} unavailable: ${(e as Error).message}`);
        continue;
      }
      await this.db
        .insertInto('platform.usage_snapshot')
        .values({
          tenant_id: s.tenant_id,
          taken_on: today,
          active_students: u.activeStudents,
          staff: u.staff,
          branches: u.branches,
          taken_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'taken_on']).doUpdateSet({
            active_students: u.activeStudents,
            staff: u.staff,
            branches: u.branches,
            taken_at: now,
          }),
        )
        .execute();
      const plan = await this.catalogue.plan(s.plan_key);
      const over = exceedsLimit(plan.limits, 'students', u.activeStudents);
      if (!over) {
        if (s.over_cap_since || s.upgrade_prompted_at) {
          await this.db
            .updateTable('platform.subscription')
            .set({ over_cap_since: null, upgrade_prompted_at: null, version: sql`version + 1` })
            .where('id', '=', s.id)
            .execute();
          if (s.upgrade_prompted_at) await this.pusher.push(s.tenant_id);
        }
        continue;
      }
      const since = s.over_cap_since ?? new Date(`${today}T00:00:00Z`);
      if (!s.over_cap_since)
        await this.db
          .updateTable('platform.subscription')
          .set({ over_cap_since: today })
          .where('id', '=', s.id)
          .execute();
      const nights =
        Math.floor((new Date(`${today}T00:00:00Z`).getTime() - since.getTime()) / 86_400_000) + 1;
      if (nights >= overCapNights && !s.upgrade_prompted_at) {
        await this.db
          .updateTable('platform.subscription')
          .set({ upgrade_prompted_at: now, version: sql`version + 1` })
          .where('id', '=', s.id)
          .execute();
        await this.db
          .insertInto('platform.billing_event')
          .values({
            tenant_id: s.tenant_id,
            subscription_id: s.id,
            kind: 'usage.over_plan_cap',
            reason: `${u.activeStudents} students over ${plan.limits.students}`,
            metadata: JSON.stringify({ nights }),
            at: now,
          })
          .execute();
        await this.pusher.push(s.tenant_id);
        await this.notifier.notify(s.tenant_id, 'upgrade_required', `${today}`, {
          students: String(u.activeStudents),
          limit: String(plan.limits.students),
        });
      }
    }
  }

  /** Tenants without a subscription get the trial they should have had; everyone is pushed again. */
  async reconcile(now: Date) {
    const missing = await this.db
      .selectFrom('platform.tenant_directory as d')
      .leftJoin('platform.subscription as s', 's.tenant_id', 'd.tenant_id')
      .select(['d.tenant_id', 'd.region', 'd.country', 'd.name', 'd.is_demo', 'd.created_at'])
      .where('s.id', 'is', null)
      .where('d.status', 'in', ['active', 'suspended'])
      .execute();
    for (const t of missing) {
      await this.subscriptions
        .ensure({
          tenantId: t.tenant_id,
          region: t.region,
          country: t.country ?? 'US',
          legalName: t.name ?? 'Organisation',
          isDemo: t.is_demo,
          startedAt: t.created_at,
        })
        .catch((e: Error) => this.logger.error(`Reconcile ${t.tenant_id}: ${e.message}`));
    }
    const all = await this.db
      .selectFrom('platform.subscription')
      .select('tenant_id')
      .where('state', '<>', 'deleted')
      .execute();
    for (const s of all) await this.pusher.push(s.tenant_id);
    this.logger.log(
      `Reconciled ${missing.length} missing subscription(s), pushed ${all.length} at ${now.toISOString()}`,
    );
  }
}
