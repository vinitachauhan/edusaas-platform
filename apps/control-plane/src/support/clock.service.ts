import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { formatMinutes } from '@edusaas/sla';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { AnnouncementsService } from './announcements.service';
import { DataRequestsService } from './data-requests.service';
import { EscalationService } from './escalation.service';
import { SUPPORT_SENDER, type SupportSender } from './infra';
import { OPEN_STATUSES, TicketsService, ticketNumber } from './tickets.service';

/** Arbitrary but fixed: one support clock across control-plane instances. */
const LOCK_KEY = 4_400_006;
const ISSUE_SYNC_MINUTES = 10;

export interface SupportTickReport {
  ran: boolean;
  breached: string[];
  autoClosed: number;
  issuesSynced: number | null;
  announcements: number;
  deletionsStarted: number;
  reconciled: number;
}

const idle: SupportTickReport = {
  ran: false,
  breached: [],
  autoClosed: 0,
  issuesSynced: null,
  announcements: 0,
  deletionsStarted: 0,
  reconciled: 0,
};

/**
 * The support clock (ADR 0006 §4, §6, §8, §10). Each tick, under a PostgreSQL advisory
 * lock: SLA breaches (due times are business-hour aware and cleared while paused, so a
 * plain comparison with now is correct across timezones and holidays), auto-close of
 * resolved tickets, issue-tracker sync, announcement email, scheduled deletions and
 * reconciling data jobs whose callback was lost.
 */
@Injectable()
export class SupportClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('SupportClock');
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    @Inject(SUPPORT_SENDER) private readonly sender: SupportSender,
    private readonly tickets: TicketsService,
    private readonly escalation: EscalationService,
    private readonly announcements: AnnouncementsService,
    private readonly dataRequests: DataRequestsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.SUPPORT_TICK_SECONDS > 0)
      this.timer = setInterval(
        () => void this.tick().catch((e: Error) => this.logger.error(e.stack ?? e.message)),
        this.env.SUPPORT_TICK_SECONDS * 1000,
      );
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(opts: { syncIssues?: boolean } = {}): Promise<SupportTickReport> {
    if (this.running) return idle;
    this.running = true;
    try {
      return await this.db.connection().execute(async (conn) => {
        const { rows } = await sql<{
          ok: boolean;
        }>`select pg_try_advisory_lock(${LOCK_KEY}) as ok`.execute(conn);
        if (!rows[0]?.ok) return idle;
        try {
          const now = this.clock.now();
          const report: SupportTickReport = { ...idle, ran: true, breached: [] };
          const step = async <T>(name: string, fn: () => Promise<T>, fallback: T): Promise<T> => {
            try {
              return await fn();
            } catch (e) {
              this.logger.error(`${name} failed: ${(e as Error).message}`);
              return fallback;
            }
          };
          report.breached = await step('breaches', () => this.breaches(now), []);
          report.autoClosed = await step('auto-close', () => this.autoClose(now), 0);
          if (opts.syncIssues ?? (await this.due('issue_sync', now, ISSUE_SYNC_MINUTES)))
            report.issuesSynced = await step('issue sync', () => this.escalation.syncOpen(), 0);
          report.announcements = await step(
            'announcements',
            () => this.announcements.deliverDue(),
            0,
          );
          report.deletionsStarted = await step(
            'deletions',
            () => this.dataRequests.runDueDeletions(),
            0,
          );
          report.reconciled = await step('data jobs', () => this.dataRequests.reconcile(), 0);
          return report;
        } finally {
          await sql`select pg_advisory_unlock(${LOCK_KEY})`.execute(conn);
        }
      });
    } finally {
      this.running = false;
    }
  }

  /** Claims a periodic job if its interval has passed. */
  private async due(name: string, now: Date, minutes: number): Promise<boolean> {
    const r = await this.db
      .insertInto('platform.scheduled_job')
      .values({ name, last_run_at: now })
      .onConflict((oc) =>
        oc
          .column('name')
          .doUpdateSet({ last_run_at: now })
          .where(
            sql<boolean>`platform.scheduled_job.last_run_at is null or platform.scheduled_job.last_run_at <= ${now}::timestamptz - make_interval(mins => ${minutes})`,
          ),
      )
      .executeTakeFirst();
    return Number(r.numInsertedOrUpdatedRows ?? 0) > 0;
  }

  /** Marks first-response and resolution breaches once each, and tells the leads. */
  private async breaches(now: Date): Promise<string[]> {
    const found: string[] = [];
    for (const target of ['first_response', 'resolution'] as const) {
      const due = target === 'first_response' ? 'first_response_due_at' : 'resolution_due_at';
      const breached =
        target === 'first_response' ? 'first_response_breached_at' : 'resolution_breached_at';
      let q = this.db
        .selectFrom('platform.ticket')
        .select(['id', 'number', 'subject', 'priority', 'tenant_name', 'assignee_staff_id', due])
        .where('status', 'in', [...OPEN_STATUSES])
        .where(due, 'is not', null)
        .where(due, '<=', now)
        .where(breached, 'is', null);
      if (target === 'first_response') q = q.where('first_responded_at', 'is', null);
      const rows = await q.limit(500).execute();
      for (const t of rows) {
        const at = (t as Record<string, unknown>)[due] as Date;
        const marked = await this.db
          .updateTable('platform.ticket')
          .set({ [breached]: at, updated_at: now })
          .where('id', '=', t.id)
          .where(breached, 'is', null)
          .executeTakeFirst();
        if (Number(marked.numUpdatedRows) === 0) continue;
        await this.db
          .insertInto('platform.ticket_event')
          .values({
            ticket_id: t.id,
            kind: 'sla_breached',
            from_value: null,
            to_value: target,
            actor_staff_id: null,
            data: JSON.stringify({ dueAt: at.toISOString() }) as never,
            at: now,
          })
          .execute();
        found.push(`${ticketNumber(t.number)}:${target}`);
        await this.tellLeads(
          t,
          target,
          Math.max(0, Math.round((now.getTime() - at.getTime()) / 60_000)),
        );
      }
    }
    return found;
  }

  private async tellLeads(
    t: {
      id: string;
      number: string;
      subject: string;
      priority: string;
      tenant_name: string | null;
      assignee_staff_id: string | null;
    },
    target: 'first_response' | 'resolution',
    lateMinutes: number,
  ) {
    const staff = await this.db
      .selectFrom('platform.staff as s')
      .leftJoin('platform.staff_role as sr', 'sr.staff_id', 's.id')
      .leftJoin('platform.role_permission as rp', 'rp.role_id', 'sr.role_id')
      .select('s.email')
      .distinct()
      .where('s.status', '=', 'active')
      .where((eb) =>
        eb.or([
          eb('rp.permission_key', '=', 'platform.tickets.assign'),
          ...(t.assignee_staff_id ? [eb('s.id', '=', t.assignee_staff_id)] : []),
        ]),
      )
      .execute();
    for (const s of staff)
      await this.sender
        .send({
          channel: 'email',
          to: s.email,
          template: 'sla_breach',
          params: {
            number: ticketNumber(t.number),
            subject: t.subject,
            priority: t.priority,
            tenant: t.tenant_name ?? '—',
            target,
            late: formatMinutes(lateMinutes),
            url: `${this.env.ADMIN_APP_URL}/support/tickets/view?id=${t.id}`,
          },
        })
        .catch((e: Error) => this.logger.warn(`Breach notice failed: ${e.message}`));
  }

  /** Resolved tickets close after the quiet period (a later message opens a linked ticket). */
  private async autoClose(now: Date): Promise<number> {
    const s = await this.db
      .selectFrom('platform.support_setting')
      .select('value')
      .where('key', '=', 'auto_close_days')
      .executeTakeFirst();
    const days = typeof s?.value === 'number' ? s.value : 7;
    const rows = await this.db
      .selectFrom('platform.ticket')
      .select('id')
      .where('status', '=', 'resolved')
      .where('resolved_at', '<=', new Date(now.getTime() - days * 86_400_000))
      .limit(500)
      .execute();
    for (const r of rows) await this.tickets.setStatus(null, r.id, 'closed', { auto: true });
    return rows.length;
  }
}
