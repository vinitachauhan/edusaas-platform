import { Inject, Injectable, Logger } from '@nestjs/common';
import type { IssueStatusCategory } from '@edusaas/db';
import { AppError, badRequest, conflict, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import { CONTROL_ENV, type ControlEnv } from '../env';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { ISSUE_TRACKER, type IssueTracker, type TrackerIssue } from './infra';
import { SlaService } from './sla.service';
import { ticketNumber, TicketsService } from './tickets.service';

const FINISHED: readonly IssueStatusCategory[] = ['done', 'cancelled'];

/** L3 escalation to Jira or Linear, with the issue's status kept on the ticket (ADR 0006 §6). */
@Injectable()
export class EscalationService {
  private readonly logger = new Logger('Escalation');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    @Inject(ISSUE_TRACKER) private readonly tracker: IssueTracker | null,
    private readonly tickets: TicketsService,
    private readonly sla: SlaService,
    private readonly audit: PlatformAudit,
  ) {}

  get trackerName() {
    return this.tracker?.name ?? null;
  }

  /** The agent writes the issue; ticket messages are not copied, so personal data stays out unless written. */
  async escalate(me: StaffContext, ticketId: string, i: { title: string; summary: string }) {
    if (!this.tracker)
      throw new AppError(503, 'tracker_not_configured', 'No issue tracker is configured');
    const t = await this.tickets.load(ticketId);
    if (t.status === 'closed' || t.status === 'resolved')
      throw conflict('ticket_finished', 'Reopen the ticket before escalating it');
    const open = await this.db
      .selectFrom('platform.issue_link')
      .select('key')
      .where('ticket_id', '=', t.id)
      .where('status_category', 'not in', [...FINISHED])
      .executeTakeFirst();
    if (open) throw conflict('already_escalated', `This ticket is already linked to ${open.key}`);
    const link = `${this.env.ADMIN_APP_URL}/support/ticket?id=${t.id}`;
    const issue = await this.tracker.create({
      title: i.title,
      description: `${i.summary}\n\nSupport ticket ${ticketNumber(t.number)}${t.plan_key ? ` (plan: ${t.plan_key})` : ''}: ${link}`,
    });
    const now = this.clock.now();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('platform.issue_link')
        .values({
          ticket_id: t.id,
          tracker: this.tracker!.name,
          external_id: issue.externalId,
          key: issue.key,
          url: issue.url,
          title: issue.title,
          status: issue.status,
          status_category: issue.category,
          synced_at: now,
          created_by: me.staffId,
          created_at: now,
        } as never)
        .execute();
      const patch: Record<string, unknown> = {
        status: 'escalated',
        escalated_at: now,
        updated_at: now,
        queue_key: 'engineering',
      };
      if (t.queue_key !== 'engineering') patch.previous_queue_key = t.queue_key;
      // Escalating does not pause the SLA (ADR 0006 §3): waiting on us is not waiting on the tenant.
      if (t.status === 'pending_tenant') Object.assign(patch, await this.resumePatch(t));
      await trx.updateTable('platform.ticket').set(patch).where('id', '=', t.id).execute();
      await trx
        .insertInto('platform.ticket_event')
        .values({
          ticket_id: t.id,
          kind: 'escalated',
          from_value: t.status,
          to_value: 'escalated',
          actor_staff_id: me.staffId,
          data: JSON.stringify({
            tracker: this.tracker!.name,
            key: issue.key,
            url: issue.url,
          }) as never,
          at: now,
        })
        .execute();
    });
    await this.audit.record(me, {
      action: 'support.escalated',
      target: { type: 'ticket', id: t.id },
      tenantId: t.tenant_id,
      metadata: { issue: issue.key, tracker: this.tracker.name },
    });
    return issue;
  }

  private resumePatch(t: Awaited<ReturnType<TicketsService['load']>>) {
    return this.sla.resume(t, this.clock.now(), {
      priority: t.priority,
      policyId: t.sla_policy_id,
      country: t.country,
      timezone: t.tenant_timezone,
      firstRespondedAt: t.first_responded_at,
    });
  }

  /** Applies an issue's latest state. A finished issue sends the ticket back to its queue for the agent. */
  async apply(
    tracker: string,
    issue: Pick<TrackerIssue, 'externalId' | 'status' | 'category'> & { title?: string },
  ) {
    const link = await this.db
      .selectFrom('platform.issue_link')
      .selectAll()
      .where('tracker', '=', tracker as never)
      .where('external_id', '=', issue.externalId)
      .executeTakeFirst();
    if (!link) return { matched: false };
    const now = this.clock.now();
    await this.db
      .updateTable('platform.issue_link')
      .set({
        status: issue.status,
        status_category: issue.category,
        synced_at: now,
        ...(issue.title ? { title: issue.title } : {}),
      })
      .where('id', '=', link.id)
      .execute();
    if (link.status_category === issue.category) return { matched: true, changed: false };
    await this.db
      .insertInto('platform.ticket_event')
      .values({
        ticket_id: link.ticket_id,
        kind: 'issue_status',
        from_value: link.status,
        to_value: issue.status,
        actor_staff_id: null,
        data: JSON.stringify({ key: link.key, category: issue.category }) as never,
        at: now,
      })
      .execute();
    if (FINISHED.includes(issue.category)) {
      const t = await this.tickets.load(link.ticket_id);
      // Never resolved automatically: the agent tells the requester (ADR 0006 §6).
      if (t.status === 'escalated')
        await this.tickets.setStatus(null, t.id, 'open', {
          reason: `Linked issue ${link.key} is ${issue.status}`,
        });
    }
    return { matched: true, changed: true };
  }

  /** Refreshes every unfinished link (missed webhooks). */
  async syncOpen(): Promise<number> {
    if (!this.tracker || this.tracker.name === 'simulated') return 0;
    const links = await this.db
      .selectFrom('platform.issue_link')
      .select(['external_id', 'tracker'])
      .where('tracker', '=', this.tracker.name)
      .where('status_category', 'not in', [...FINISHED])
      .execute();
    let n = 0;
    for (const l of links) {
      try {
        const issue = await this.tracker.get(l.external_id);
        if ((await this.apply(l.tracker, issue)).changed) n++;
      } catch (e) {
        this.logger.warn(`Sync of ${l.external_id} failed: ${(e as Error).message}`);
      }
    }
    return n;
  }

  /** Local and dev: moves a simulated issue through its states. */
  async simulate(me: StaffContext, linkId: string, category: IssueStatusCategory) {
    if (this.env.APP_ENV === 'staging' || this.env.APP_ENV === 'production')
      throw badRequest('not_available', 'Only in local and dev');
    const link = await this.db
      .selectFrom('platform.issue_link')
      .selectAll()
      .where('id', '=', linkId)
      .executeTakeFirst();
    if (!link || link.tracker !== 'simulated') throw notFound('Simulated issue');
    const names: Record<IssueStatusCategory, string> = {
      todo: 'Todo',
      in_progress: 'In Progress',
      done: 'Done',
      cancelled: 'Cancelled',
    };
    await this.audit.record(me, {
      action: 'support.issue_simulated',
      target: { type: 'issue_link', id: link.id },
      metadata: { category },
    });
    return this.apply('simulated', {
      externalId: link.external_id,
      status: names[category],
      category,
    });
  }
}
