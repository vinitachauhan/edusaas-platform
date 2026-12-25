import { createHash, randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type {
  GlobalDatabase,
  TicketAttachment,
  TicketCategory,
  TicketChannel,
  TicketPriority,
  TicketStatus,
} from '@edusaas/db';
import { AppError, badRequest, conflict, forbidden, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import { CONTROL_ENV, type ControlEnv } from '../env';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { SUPPORT_SENDER, type SupportSender } from './infra';
import { SlaService, type TicketSla } from './sla.service';
import { TenantInfoService, type TenantSnapshot } from './tenant-info.service';

type Trx = Transaction<GlobalDatabase>;

export const OPEN_STATUSES: readonly TicketStatus[] = [
  'new',
  'open',
  'pending_tenant',
  'escalated',
];

export const ticketNumber = (n: string | number) => `T-${String(n).padStart(6, '0')}`;

export interface Requester {
  personId?: string | null;
  userId?: string | null;
  name: string;
  email?: string | null;
  phone?: string | null;
  roles?: string[];
}

export interface CreateTicket {
  tenant: TenantSnapshot | null;
  requester: Requester;
  channel: TicketChannel;
  subject: string;
  body: string;
  category: TicketCategory;
  priority?: TicketPriority;
  attachments?: TicketAttachment[];
  externalId?: string | null;
}

/** Which tenant-facing statuses a requester sees (no internal detail). */
const TENANT_STATUS: Record<TicketStatus, string> = {
  new: 'open',
  open: 'open',
  pending_tenant: 'awaiting_you',
  escalated: 'with_engineers',
  resolved: 'resolved',
  closed: 'closed',
};

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** Support tickets (ADR 0006 §2–3). */
@Injectable()
export class TicketsService {
  private readonly logger = new Logger('Tickets');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    @Inject(SUPPORT_SENDER) private readonly sender: SupportSender,
    private readonly sla: SlaService,
    private readonly tenants: TenantInfoService,
    private readonly audit: PlatformAudit,
  ) {}

  replyAddress(token: string) {
    return `support+${token}@${this.env.SUPPORT_EMAIL_DOMAIN}`;
  }

  private async setting<T>(key: string, fallback: T): Promise<T> {
    const r = await this.db
      .selectFrom('platform.support_setting')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();
    return (r?.value as T | undefined) ?? fallback;
  }

  private async queueFor(category: TicketCategory): Promise<string> {
    const q = await this.db
      .selectFrom('platform.support_queue')
      .select('key')
      .where('active', '=', true)
      .where(sql<boolean>`${category} = any(categories)`)
      .orderBy('sort')
      .executeTakeFirst();
    return q?.key ?? 'general';
  }

  async load(id: string, trx?: Trx) {
    const t = await (trx ?? this.db)
      .selectFrom('platform.ticket')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!t) throw notFound('Ticket');
    return t;
  }

  private slaInput(t: {
    priority: TicketPriority;
    sla_policy_id: string | null;
    country: string | null;
    tenant_timezone: string;
    first_responded_at: Date | null;
  }) {
    return {
      priority: t.priority,
      policyId: t.sla_policy_id,
      country: t.country,
      timezone: t.tenant_timezone,
      firstRespondedAt: t.first_responded_at,
    };
  }

  private async event(
    trx: Trx | ControlDb,
    ticketId: string,
    kind: string,
    from: string | null,
    to: string | null,
    actor: string | null,
    data: Record<string, unknown> = {},
  ) {
    await trx
      .insertInto('platform.ticket_event')
      .values({
        ticket_id: ticketId,
        kind,
        from_value: from,
        to_value: to,
        actor_staff_id: actor,
        data: JSON.stringify(data) as never,
        at: this.clock.now(),
      })
      .execute();
  }

  private async notify(
    t: {
      number: string;
      subject: string;
      channel: TicketChannel;
      requester_email: string | null;
      requester_phone: string | null;
      reply_token: string;
      requester_name: string;
    },
    template: 'ticket_received' | 'ticket_reply' | 'ticket_resolved',
    params: Record<string, string> = {},
  ) {
    const base = {
      number: ticketNumber(t.number),
      subject: t.subject,
      name: t.requester_name,
      ...params,
    };
    try {
      if (t.channel === 'whatsapp' && t.requester_phone)
        await this.sender.send({
          channel: 'whatsapp',
          to: t.requester_phone,
          template,
          params: base,
        });
      else if (t.requester_email)
        await this.sender.send({
          channel: 'email',
          to: t.requester_email,
          template,
          replyTo: this.replyAddress(t.reply_token),
          params: base,
        });
    } catch (e) {
      this.logger.error(
        `Could not notify the requester of ${ticketNumber(t.number)}: ${(e as Error).message}`,
      );
    }
  }

  // ------------------------------------------------------------------ creating

  async create(c: CreateTicket, actor: StaffContext | null = null) {
    const now = this.clock.now();
    const queue = await this.queueFor(c.category);
    const priority = c.priority ?? 'P3';
    const timezone = SlaService.timezone(c.tenant?.timezone);
    const clock: TicketSla = await this.sla.start(now, {
      tenantId: c.tenant?.tenantId ?? null,
      planKey: c.tenant?.planKey ?? null,
      country: c.tenant?.country ?? null,
      timezone,
      priority,
    });
    const t = await this.db.transaction().execute(async (trx) => {
      const t = await trx
        .insertInto('platform.ticket')
        .values({
          tenant_id: c.tenant?.tenantId ?? null,
          region: c.tenant?.region ?? null,
          tenant_name: c.tenant?.name ?? null,
          plan_key: c.tenant?.planKey ?? null,
          country: c.tenant?.country ?? null,
          tenant_timezone: timezone,
          requester_person_id: c.requester.personId ?? null,
          requester_user_id: c.requester.userId ?? null,
          requester_name: c.requester.name,
          requester_email: c.requester.email ?? null,
          requester_phone: c.requester.phone ?? null,
          requester_roles: c.requester.roles ?? [],
          channel: c.channel,
          subject: c.subject,
          category: c.category,
          priority,
          queue_key: queue,
          ...clock,
          last_requester_message_at: now,
          created_at: now,
          updated_at: now,
        } as never)
        .returningAll()
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('platform.ticket_message')
        .values({
          ticket_id: t.id,
          // A phone call logged by an agent is still the requester's words.
          kind: 'requester',
          author_staff_id: actor?.staffId ?? null,
          author_name: c.requester.name,
          body: c.body,
          channel: c.channel,
          external_id: c.externalId ?? null,
          attachments: JSON.stringify(c.attachments ?? []) as never,
          created_at: now,
        } as never)
        .execute();
      await this.event(trx, t.id, 'created', null, 'new', actor?.staffId ?? null, {
        channel: c.channel,
        queue,
        priority,
      });
      return t;
    });
    if (actor)
      await this.audit.record(actor, {
        action: 'support.ticket_logged',
        target: { type: 'ticket', id: t.id },
        tenantId: t.tenant_id,
        metadata: { number: ticketNumber(t.number), channel: c.channel },
      });
    else await this.notify(t, 'ticket_received');
    return t;
  }

  // ------------------------------------------------------------------ requester side

  /**
   * A message from the requester (widget, email or WhatsApp). Waiting on them resumes the
   * clock; a resolved ticket reopens within the reopen window; a closed one starts a new,
   * linked ticket.
   */
  async requesterMessage(
    ticketId: string,
    m: {
      body: string;
      channel: TicketChannel;
      externalId?: string | null;
      attachments?: TicketAttachment[];
    },
  ) {
    const now = this.clock.now();
    const t = await this.load(ticketId);
    if (m.externalId) {
      const dup = await this.db
        .selectFrom('platform.ticket_message')
        .select('id')
        .where('channel', '=', m.channel)
        .where('external_id', '=', m.externalId)
        .executeTakeFirst();
      if (dup) return t;
    }
    const reopenDays = await this.setting('reopen_days', 7);
    if (
      t.status === 'closed' ||
      (t.status === 'resolved' &&
        t.resolved_at &&
        now.getTime() - t.resolved_at.getTime() > reopenDays * 86_400_000)
    ) {
      const tenant = t.tenant_id ? await this.tenants.snapshot(t.tenant_id) : null;
      const created = await this.create({
        tenant,
        requester: {
          personId: t.requester_person_id,
          userId: t.requester_user_id,
          name: t.requester_name,
          email: t.requester_email,
          phone: t.requester_phone,
          roles: t.requester_roles,
        },
        channel: m.channel,
        subject: t.subject.startsWith('Re: ') ? t.subject : `Re: ${t.subject}`.slice(0, 200),
        body: m.body,
        category: t.category,
        priority: t.priority,
        attachments: m.attachments,
        externalId: m.externalId,
      });
      await this.db
        .updateTable('platform.ticket')
        .set({ related_ticket_id: t.id })
        .where('id', '=', created.id)
        .execute();
      return created;
    }
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('platform.ticket_message')
        .values({
          ticket_id: t.id,
          kind: 'requester',
          author_name: t.requester_name,
          body: m.body,
          channel: m.channel,
          external_id: m.externalId ?? null,
          attachments: JSON.stringify(m.attachments ?? []) as never,
          created_at: now,
        } as never)
        .execute();
      let patch: Record<string, unknown> = { last_requester_message_at: now, updated_at: now };
      if (t.status === 'pending_tenant' || t.status === 'resolved') {
        patch = { ...patch, ...(await this.sla.resume(t, now, this.slaInput(t))), status: 'open' };
        if (t.status === 'resolved')
          patch = {
            ...patch,
            resolved_at: null,
            reopened_count: t.reopened_count + 1,
            csat_score: null,
            csat_comment: null,
            csat_at: null,
            csat_token_hash: null,
          };
        await this.event(
          trx,
          t.id,
          t.status === 'resolved' ? 'reopened' : 'status',
          t.status,
          'open',
          null,
          { by: 'requester' },
        );
      }
      await trx.updateTable('platform.ticket').set(patch).where('id', '=', t.id).execute();
    });
    return this.load(t.id);
  }

  /** CSAT from the widget (by the requester) or the emailed one-time link. */
  async rate(
    ticketId: string,
    by: { userId: string } | { token: string },
    score: number,
    comment: string | null,
  ) {
    const t = await this.load(ticketId);
    if (t.status !== 'resolved' && t.status !== 'closed')
      throw conflict('not_resolved', 'You can rate a request once it is resolved');
    if (
      'userId' in by
        ? t.requester_user_id !== by.userId
        : !t.csat_token_hash || t.csat_token_hash !== hashToken(by.token)
    )
      throw forbidden('This rating link is not valid');
    if (t.csat_at)
      throw conflict('already_rated', 'Thank you, this request has already been rated');
    await this.db
      .updateTable('platform.ticket')
      .set({
        csat_score: score,
        csat_comment: comment,
        csat_at: this.clock.now(),
        csat_token_hash: null,
        updated_at: this.clock.now(),
      })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'csat', null, String(score), null);
  }

  // ------------------------------------------------------------------ staff side

  /** A public reply. The first one stops the first-response timer. */
  async reply(
    me: StaffContext,
    ticketId: string,
    r: {
      body: string;
      status?: 'open' | 'pending_tenant' | 'resolved';
      attachments?: TicketAttachment[];
    },
  ) {
    const now = this.clock.now();
    const t = await this.load(ticketId);
    if (t.status === 'closed') throw conflict('ticket_closed', 'This ticket is closed');
    await this.db.transaction().execute(async (trx) => {
      await trx
        .insertInto('platform.ticket_message')
        .values({
          ticket_id: t.id,
          kind: 'reply',
          author_staff_id: me.staffId,
          author_name: me.displayName,
          body: r.body,
          channel:
            t.channel === 'whatsapp' ? 'whatsapp' : t.channel === 'email' ? 'email' : 'in_app',
          attachments: JSON.stringify(r.attachments ?? []) as never,
          created_at: now,
        } as never)
        .execute();
      const patch: Record<string, unknown> = { last_staff_reply_at: now, updated_at: now };
      if (!t.first_responded_at) {
        patch.first_responded_at = now;
        patch.first_response_due_at = null;
        // A late first reply that the clock has not marked yet is still a breach.
        if (
          t.first_response_due_at &&
          t.first_response_due_at <= now &&
          !t.first_response_breached_at
        )
          patch.first_response_breached_at = t.first_response_due_at;
        await this.event(trx, t.id, 'first_response', null, null, me.staffId);
      }
      if (t.status === 'new' && !r.status) patch.status = 'open';
      if (!t.assignee_staff_id) patch.assignee_staff_id = me.staffId;
      await trx.updateTable('platform.ticket').set(patch).where('id', '=', t.id).execute();
    });
    await this.notify(t, 'ticket_reply', { reply: r.body.slice(0, 2000), agent: me.displayName });
    if (r.status && r.status !== t.status) await this.setStatus(me, t.id, r.status);
    return this.load(t.id);
  }

  async note(me: StaffContext, ticketId: string, body: string) {
    const t = await this.load(ticketId);
    await this.db
      .insertInto('platform.ticket_message')
      .values({
        ticket_id: t.id,
        kind: 'note',
        author_staff_id: me.staffId,
        author_name: me.displayName,
        body,
        channel: 'staff',
        created_at: this.clock.now(),
      } as never)
      .execute();
    await this.db
      .updateTable('platform.ticket')
      .set({ updated_at: this.clock.now() })
      .where('id', '=', t.id)
      .execute();
  }

  /** Status changes drive the SLA clock: waiting on the tenant and resolved pause it. */
  async setStatus(
    me: StaffContext | null,
    ticketId: string,
    to: TicketStatus,
    data: Record<string, unknown> = {},
  ) {
    const now = this.clock.now();
    const t = await this.load(ticketId);
    if (t.status === to) return t;
    if (t.status === 'closed')
      throw conflict(
        'ticket_closed',
        'A closed ticket cannot change. A new message opens a linked ticket.',
      );
    if (to === 'new') throw badRequest('invalid_status', 'A ticket cannot go back to new');
    if (to === 'escalated')
      throw badRequest(
        'invalid_status',
        'Escalate through the L3 escalation, which links an issue',
      );
    if (t.status === 'escalated' && me && (to === 'open' || to === 'pending_tenant')) {
      const open = await this.db
        .selectFrom('platform.issue_link')
        .select('id')
        .where('ticket_id', '=', t.id)
        .where('status_category', 'in', ['todo', 'in_progress'])
        .executeTakeFirst();
      if (open) data.issueStillOpen = true;
    }
    const pausing = to === 'pending_tenant' || to === 'resolved' || to === 'closed';
    const wasPaused = t.status === 'pending_tenant' || t.status === 'resolved';
    let patch: Record<string, unknown> = { status: to, updated_at: now };
    if (pausing && !t.sla_paused_at)
      patch = { ...patch, ...(await this.sla.pause(t, now, this.slaInput(t))) };
    if (!pausing && wasPaused)
      patch = { ...patch, ...(await this.sla.resume(t, now, this.slaInput(t))) };
    let csatToken: string | null = null;
    if (to === 'resolved') {
      csatToken = randomBytes(24).toString('base64url');
      patch = { ...patch, resolved_at: now, csat_token_hash: hashToken(csatToken) };
    }
    if (to === 'closed') patch.closed_at = now;
    if (t.status === 'resolved' && to === 'open')
      patch = {
        ...patch,
        resolved_at: null,
        reopened_count: t.reopened_count + 1,
        csat_score: null,
        csat_comment: null,
        csat_at: null,
        csat_token_hash: null,
      };
    if (
      t.status === 'escalated' &&
      (to === 'open' || to === 'pending_tenant' || to === 'resolved') &&
      t.previous_queue_key
    )
      patch = { ...patch, queue_key: t.previous_queue_key, previous_queue_key: null };
    await this.db.transaction().execute(async (trx) => {
      await trx.updateTable('platform.ticket').set(patch).where('id', '=', t.id).execute();
      await this.event(trx, t.id, 'status', t.status, to, me?.staffId ?? null, data);
    });
    if (to === 'resolved' && csatToken) {
      await this.notify(t, 'ticket_resolved', {
        rateUrl: `${this.env.WEB_APP_URL}/help/rate?ticket=${t.id}&token=${csatToken}`,
      });
    }
    return this.load(t.id);
  }

  async setPriority(me: StaffContext, ticketId: string, priority: TicketPriority) {
    const t = await this.load(ticketId);
    if (t.priority === priority) return t;
    const now = this.clock.now();
    const before = this.slaInput(t);
    const patch = await this.sla.recompute(t, now, before, { ...before, priority });
    await this.db
      .updateTable('platform.ticket')
      .set({ ...patch, priority, updated_at: now })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'priority', t.priority, priority, me.staffId);
    return this.load(t.id);
  }

  async setCategory(me: StaffContext, ticketId: string, category: TicketCategory) {
    const t = await this.load(ticketId);
    if (t.category === category) return t;
    await this.db
      .updateTable('platform.ticket')
      .set({ category, updated_at: this.clock.now() })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'category', t.category, category, me.staffId);
    return this.load(t.id);
  }

  /** Agents take or release their own tickets; Support Leads assign anyone (ADR 0006 §3). */
  async assign(me: StaffContext, ticketId: string, assignee: string | null) {
    const t = await this.load(ticketId);
    const lead = me.permissions.has('platform.tickets.assign');
    if (!lead) {
      const self = assignee === me.staffId && !t.assignee_staff_id;
      const release = assignee === null && t.assignee_staff_id === me.staffId;
      if (!self && !release) throw forbidden('Only a Support Lead can assign tickets to others');
    }
    if (assignee) {
      const s = await this.db
        .selectFrom('platform.staff as s')
        .innerJoin('platform.staff_role as sr', 'sr.staff_id', 's.id')
        .innerJoin('platform.role_permission as rp', 'rp.role_id', 'sr.role_id')
        .select('s.id')
        .where('s.id', '=', assignee)
        .where('s.status', '=', 'active')
        .where('rp.permission_key', '=', 'platform.tickets.work')
        .executeTakeFirst();
      if (!s) throw badRequest('invalid_assignee', 'That person cannot work support tickets');
    }
    await this.db
      .updateTable('platform.ticket')
      .set({ assignee_staff_id: assignee, updated_at: this.clock.now() })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'assigned', t.assignee_staff_id, assignee, me.staffId);
    return this.load(t.id);
  }

  async move(me: StaffContext, ticketId: string, queue: string) {
    const t = await this.load(ticketId);
    const q = await this.db
      .selectFrom('platform.support_queue')
      .select('key')
      .where('key', '=', queue)
      .where('active', '=', true)
      .executeTakeFirst();
    if (!q) throw badRequest('invalid_queue', 'Choose an active queue');
    if (t.queue_key === queue) return t;
    await this.db
      .updateTable('platform.ticket')
      .set({ queue_key: queue, updated_at: this.clock.now() })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'queue', t.queue_key, queue, me.staffId);
    return this.load(t.id);
  }

  /** An email or WhatsApp ticket from an unknown sender, linked by an agent. */
  async linkTenant(me: StaffContext, ticketId: string, tenantId: string) {
    const t = await this.load(ticketId);
    if (t.tenant_id)
      throw conflict('already_linked', 'This ticket is already linked to an organisation');
    const snap = await this.tenants.snapshot(tenantId);
    if (!snap) throw notFound('Organisation');
    const now = this.clock.now();
    const policy = await this.sla.policyFor({
      tenantId,
      planKey: snap.planKey,
      country: snap.country,
    });
    const before = this.slaInput(t);
    const after = {
      ...before,
      policyId: policy?.id ?? null,
      country: snap.country,
      timezone: snap.timezone,
    };
    const patch = await this.sla.recompute(t, now, before, after);
    await this.db
      .updateTable('platform.ticket')
      .set({
        ...patch,
        tenant_id: tenantId,
        region: snap.region,
        tenant_name: snap.name,
        plan_key: snap.planKey,
        country: snap.country,
        tenant_timezone: snap.timezone,
        updated_at: now,
      })
      .where('id', '=', t.id)
      .execute();
    await this.event(this.db, t.id, 'tenant_linked', null, tenantId, me.staffId);
    await this.audit.record(me, {
      action: 'support.ticket_linked',
      target: { type: 'ticket', id: t.id },
      tenantId,
    });
    return this.load(t.id);
  }

  /** Fills a canned reply's placeholders; unknown placeholders are refused, never sent raw. */
  async renderCanned(me: StaffContext, ticketId: string, cannedId: string) {
    const [t, c] = await Promise.all([
      this.load(ticketId),
      this.db
        .selectFrom('platform.canned_reply')
        .select(['body', 'active'])
        .where('id', '=', cannedId)
        .executeTakeFirst(),
    ]);
    if (!c?.active) throw notFound('Canned reply');
    const values: Record<string, string> = {
      'requester.name': t.requester_name.split(' ')[0] ?? t.requester_name,
      'tenant.name': t.tenant_name ?? 'your organisation',
      'agent.name': me.displayName,
      'ticket.number': ticketNumber(t.number),
    };
    const unknown: string[] = [];
    const body = c.body.replace(/\{\{\s*([a-z.]+)\s*\}\}/g, (_m, k: string) => {
      if (k in values) return values[k]!;
      unknown.push(k);
      return '';
    });
    if (unknown.length)
      throw badRequest('unknown_placeholder', `Unknown placeholder: ${unknown.join(', ')}`);
    return { body };
  }

  // ------------------------------------------------------------------ reading

  async list(
    me: StaffContext,
    f: {
      queue?: string;
      status?: 'open' | TicketStatus | 'all';
      assignee?: 'me' | 'unassigned' | string;
      tenantId?: string;
      breached?: boolean;
      q?: string;
      cursor?: string;
      limit: number;
    },
  ) {
    let q = this.db
      .selectFrom('platform.ticket as t')
      .leftJoin('platform.staff as s', 's.id', 't.assignee_staff_id')
      .select([
        't.id',
        't.number',
        't.subject',
        't.status',
        't.priority',
        't.category',
        't.queue_key',
        't.channel',
        't.tenant_id',
        't.tenant_name',
        't.plan_key',
        't.requester_name',
        't.assignee_staff_id',
        's.display_name as assignee_name',
        't.first_response_due_at',
        't.first_response_breached_at',
        't.resolution_due_at',
        't.resolution_breached_at',
        't.sla_paused_at',
        't.first_responded_at',
        't.created_at',
        't.updated_at',
      ]);
    const status = f.status ?? 'open';
    if (status === 'open') q = q.where('t.status', 'in', [...OPEN_STATUSES]);
    else if (status !== 'all') q = q.where('t.status', '=', status);
    if (f.queue) q = q.where('t.queue_key', '=', f.queue);
    if (f.assignee === 'me') q = q.where('t.assignee_staff_id', '=', me.staffId);
    else if (f.assignee === 'unassigned') q = q.where('t.assignee_staff_id', 'is', null);
    else if (f.assignee) q = q.where('t.assignee_staff_id', '=', f.assignee);
    if (f.tenantId) q = q.where('t.tenant_id', '=', f.tenantId);
    if (f.breached)
      q = q.where((eb) =>
        eb.or([
          eb('t.first_response_breached_at', 'is not', null),
          eb('t.resolution_breached_at', 'is not', null),
        ]),
      );
    if (f.q) {
      const m = /^t-?0*(\d+)$/i.exec(f.q.trim());
      q = m
        ? q.where('t.number', '=', m[1]! as never)
        : q.where('t.subject', 'ilike', `%${f.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    if (f.cursor) q = q.where('t.number', '<', f.cursor as never);
    // Most urgent first: breached, then the nearest due time, then newest.
    const rows = await q
      .orderBy(sql`coalesce(t.first_response_breached_at, t.resolution_breached_at) is null`)
      .orderBy(sql`coalesce(t.first_response_due_at, t.resolution_due_at) asc nulls last`)
      .orderBy('t.number', 'desc')
      .limit(f.limit + 1)
      .execute();
    return {
      tickets: rows.slice(0, f.limit).map((r) => ({ ...r, number: ticketNumber(r.number) })),
      hasMore: rows.length > f.limit,
    };
  }

  /** Everything an agent sees: messages with notes, events, linked issues. */
  async get(id: string) {
    const t = await this.load(id);
    const [messages, events, links, assignee] = await Promise.all([
      this.db
        .selectFrom('platform.ticket_message')
        .selectAll()
        .where('ticket_id', '=', id)
        .orderBy('created_at')
        .execute(),
      this.db
        .selectFrom('platform.ticket_event as e')
        .leftJoin('platform.staff as s', 's.id', 'e.actor_staff_id')
        .select([
          'e.id',
          'e.kind',
          'e.from_value',
          'e.to_value',
          'e.data',
          'e.at',
          's.display_name as actor_name',
        ])
        .where('e.ticket_id', '=', id)
        .orderBy('e.id')
        .execute(),
      this.db
        .selectFrom('platform.issue_link')
        .selectAll()
        .where('ticket_id', '=', id)
        .orderBy('created_at')
        .execute(),
      t.assignee_staff_id
        ? this.db
            .selectFrom('platform.staff')
            .select(['id', 'display_name'])
            .where('id', '=', t.assignee_staff_id)
            .executeTakeFirst()
        : null,
    ]);
    const impersonations = t.tenant_id
      ? await this.db
          .selectFrom('platform.impersonation')
          .select(['id', 'status', 'created_at', 'ticket_ref'])
          .where('tenant_id', '=', t.tenant_id)
          .where(sql<boolean>`upper(ticket_ref) = ${ticketNumber(t.number)}`)
          .orderBy('created_at', 'desc')
          .execute()
      : [];
    const { csat_token_hash: _h, reply_token: _r, ...rest } = t;
    return {
      ticket: {
        ...rest,
        number: ticketNumber(t.number),
        assigneeName: assignee?.display_name ?? null,
      },
      messages,
      events,
      issues: links,
      impersonations,
    };
  }

  // ------------------------------------------------------------------ tenant-facing (via the region)

  async tenantList(tenantId: string, userId: string, allTenant: boolean) {
    let q = this.db
      .selectFrom('platform.ticket')
      .select([
        'id',
        'number',
        'subject',
        'status',
        'priority',
        'category',
        'requester_name',
        'created_at',
        'updated_at',
        'last_staff_reply_at',
        'csat_at',
      ])
      .where('tenant_id', '=', tenantId);
    if (!allTenant) q = q.where('requester_user_id', '=', userId);
    const rows = await q.orderBy('number', 'desc').limit(100).execute();
    return rows.map(({ status, number, csat_at, ...r }) => ({
      ...r,
      number: ticketNumber(number),
      status: TENANT_STATUS[status],
      canRate: (status === 'resolved' || status === 'closed') && !csat_at,
    }));
  }

  /** The requester's view: no internal notes, no SLA internals, no staff ids. */
  async tenantGet(tenantId: string, userId: string, allTenant: boolean, id: string) {
    const t = await this.load(id);
    if (t.tenant_id !== tenantId || (!allTenant && t.requester_user_id !== userId))
      throw notFound('Request');
    const messages = await this.db
      .selectFrom('platform.ticket_message')
      .select(['id', 'kind', 'author_name', 'body', 'attachments', 'created_at'])
      .where('ticket_id', '=', id)
      .where('kind', '!=', 'note')
      .orderBy('created_at')
      .execute();
    return {
      id: t.id,
      number: ticketNumber(t.number),
      subject: t.subject,
      status: TENANT_STATUS[t.status],
      priority: t.priority,
      category: t.category,
      requesterName: t.requester_name,
      createdAt: t.created_at,
      mine: t.requester_user_id === userId,
      canRate:
        (t.status === 'resolved' || t.status === 'closed') &&
        !t.csat_at &&
        t.requester_user_id === userId,
      csatScore: t.csat_score,
      messages: messages.map((m) => ({
        id: m.id,
        from: m.kind === 'requester' ? 'you' : 'support',
        authorName:
          m.kind === 'requester'
            ? m.author_name
            : `${m.author_name.split(' ')[0]} (EduSaaS support)`,
        body: m.body,
        attachments: (m.attachments as TicketAttachment[]).map((a) => ({
          name: a.name,
          size: a.size,
          key: a.key,
        })),
        createdAt: m.created_at,
      })),
    };
  }

  async assertTenantTicket(tenantId: string, userId: string, allTenant: boolean, id: string) {
    const t = await this.load(id);
    if (t.tenant_id !== tenantId || (!allTenant && t.requester_user_id !== userId))
      throw notFound('Request');
    return t;
  }

  /** Staff with ticket rights see attachment keys; the region streams the file. */
  async attachment(ticketId: string, key: string) {
    const rows = await this.db
      .selectFrom('platform.ticket_message')
      .select('attachments')
      .where('ticket_id', '=', ticketId)
      .execute();
    for (const r of rows) {
      const a = (r.attachments as TicketAttachment[]).find((x) => x.key === key);
      if (a) return a;
    }
    throw new AppError(404, 'not_found', 'Attachment not found');
  }
}
