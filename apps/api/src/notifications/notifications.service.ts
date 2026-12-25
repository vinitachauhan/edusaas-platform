import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import type { AlertChannel, AttendanceStatus, CreditChannel, NotificationKind } from '@edusaas/db';
import { creditCost, localDate } from '@edusaas/domain';
import type { PushSender } from '@edusaas/messaging';
import { CreditsService } from '../comms/credits.service';
import { API_ENV, type ApiEnv } from '../env';
import { TenantPools } from '../tenancy/tenant-pools.service';
import {
  MESSAGE_SENDER,
  type MessageSender,
  type OutgoingMessage,
  ProviderError,
  PUSH_SENDER,
} from '../infra/message-sender';
import { render } from './templates';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const MAX_ATTEMPTS = 5;

export interface AttendanceChangeForAlert {
  studentId: string;
  from: AttendanceStatus | null;
  to: AttendanceStatus;
}

export interface AlertSession {
  id: string;
  kind: 'daily' | 'period';
  onDate: string;
  periodName: string | null;
  subjectName: string | null;
}

/**
 * Notifications (ADR 0008 §9). Rows are written in the caller's transaction, so an
 * alert exists exactly when the register change does; `kick` sends them right after
 * commit, and a sweep retries failures. A dedupe key per session, student and status
 * means saving the same register again never alerts twice.
 */
@Injectable()
export class NotificationsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Notifications');
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
    @Inject(PUSH_SENDER) private readonly pushSender: PushSender,
    private readonly db: TenantDb,
    private readonly credits: CreditsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.NOTIFY_SWEEP_SECONDS > 0) {
      this.timer = setInterval(() => void this.sweep(), this.env.NOTIFY_SWEEP_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.idle();
  }

  /** Waits for sends started by `kick` (tests). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  /** Call after the transaction that queued notifications has committed. */
  kick(tenantId: string) {
    const p = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.flush(tenantId))
      .catch((e: Error) => this.logger.error(`Sending notifications failed: ${e.message}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /** Sends every queued message for every tenant (retry sweep). */
  async sweep(): Promise<number> {
    try {
      const tenants = await this.pools.tenantsWithWork(async (db) =>
        (
          await sql<{ tenant_id: string }>`select * from app.pending_notifications()`.execute(db)
        ).rows.map((r) => r.tenant_id),
      );
      let n = 0;
      for (const t of tenants) n += await this.flush(t);
      return n;
    } catch (e) {
      this.logger.error(`Notification sweep failed: ${(e as Error).message}`);
      return 0;
    }
  }

  /**
   * Sends one tenant's queued push, email, SMS and WhatsApp messages (ADR 0011 §4, §5).
   * Rows are claimed with SKIP LOCKED. Paid channels take their credits in the same
   * transaction before sending, and get them back if the provider refuses the message.
   */
  async flush(tenantId: string): Promise<number> {
    return this.db.runAsSystem(tenantId, async (trx) => {
      // Claimed alone (FOR UPDATE cannot lock the nullable side of a join), then addressed.
      const queued = await trx
        .selectFrom('app.notification')
        .select(['id', 'kind', 'channel', 'params', 'attempts', 'guardian_id', 'membership_id'])
        .where('status', '=', 'queued')
        .where('attempts', '<', MAX_ATTEMPTS)
        .orderBy('created_at')
        .limit(200)
        .forUpdate()
        .skipLocked()
        .execute();
      if (!queued.length) return 0;
      const contacts = await this.contacts(trx, queued);
      const tenant = await trx
        .selectFrom('app.tenant')
        .select(['name', 'country', 'timezone'])
        .executeTakeFirstOrThrow();
      const comms = await trx.selectFrom('app.comms_setting').selectAll().executeTakeFirst();
      const warnings = new Set<CreditChannel>();
      let sent = 0;
      const finish = (id: string, set: Record<string, unknown>) =>
        trx.updateTable('app.notification').set(set).where('id', '=', id).execute();

      for (const r of queued) {
        const c = contacts(r.guardian_id, r.membership_id);
        if (r.channel === 'in_app') {
          await finish(r.id, { status: 'sent', sent_at: new Date() });
          continue;
        }
        if (r.channel === 'push') {
          const outcome = await this.push(trx, r.membership_id, r.kind, r.params);
          await finish(r.id, {
            status: outcome,
            sent_at: outcome === 'sent' ? new Date() : null,
            attempts: r.attempts + 1,
            ...(outcome === 'skipped' ? { last_error: 'no_devices' } : {}),
          });
          if (outcome === 'sent') sent++;
          continue;
        }
        const to = r.channel === 'email' ? c.email : c.phone;
        if (!to) {
          await finish(r.id, { status: 'skipped', last_error: 'no_contact', sent_at: new Date() });
          continue;
        }
        const message: OutgoingMessage = {
          channel: r.channel,
          to,
          template: r.kind,
          params: r.params,
        };
        let cost = 0;
        if (r.channel === 'sms' || r.channel === 'whatsapp') {
          if (r.channel === 'sms' && tenant.country === 'IN') {
            const dlt = comms?.sms_templates?.[r.kind];
            if (!dlt) {
              await finish(r.id, { status: 'skipped', last_error: 'no_dlt_template' });
              continue;
            }
            message.dlt = {
              templateId: dlt,
              entityId: comms?.dlt_entity_id ?? null,
              senderId: comms?.sms_sender_id ?? null,
            };
          }
          if (r.channel === 'whatsapp') {
            const wa = comms?.whatsapp_templates?.[r.kind];
            if (!wa) {
              await finish(r.id, { status: 'skipped', last_error: 'no_whatsapp_template' });
              continue;
            }
            message.whatsappTemplate = wa;
          }
          cost = creditCost(r.channel, render(r.kind, r.params).sms);
          const after = await this.credits.take(trx, tenantId, r.channel, cost, r.id);
          if (after === null) {
            await finish(r.id, { status: 'no_credit', last_error: 'no_credits' });
            continue;
          }
          if (after < (comms?.credit_warning_level ?? 100)) warnings.add(r.channel);
        }
        try {
          await this.sender.send(message);
          await finish(r.id, {
            status: 'sent',
            sent_at: new Date(),
            attempts: r.attempts + 1,
            credits_used: cost,
          });
          sent++;
        } catch (e) {
          if (cost)
            await this.credits.refund(trx, tenantId, r.channel as CreditChannel, cost, r.id);
          const attempts = r.attempts + 1;
          const permanent = e instanceof ProviderError && e.permanent;
          await finish(r.id, {
            attempts,
            status: permanent || attempts >= MAX_ATTEMPTS ? 'failed' : 'queued',
            last_error: (e as Error).message.slice(0, 500),
          });
        }
      }
      if (warnings.size) await this.warnLowCredits(trx, tenantId, tenant, warnings);
      return sent;
    });
  }

  /** Phone and email for each queued row: the guardian record, else the member's account. */
  private async contacts(
    trx: TenantTrx,
    rows: readonly { guardian_id: string | null; membership_id: string | null }[],
  ) {
    const guardianIds = [
      ...new Set(rows.map((r) => r.guardian_id).filter((g): g is string => !!g)),
    ];
    const memberIds = [
      ...new Set(
        rows.filter((r) => !r.guardian_id && r.membership_id).map((r) => r.membership_id!),
      ),
    ];
    const guardians = new Map(
      (guardianIds.length
        ? await trx
            .selectFrom('app.guardian')
            .select(['id', 'phone', 'email'])
            .where('id', 'in', guardianIds)
            .execute()
        : []
      ).map((g) => [g.id, g]),
    );
    const members = new Map<string, { phone: string | null; email: string | null }>();
    if (memberIds.length) {
      const accounts = await trx
        .selectFrom('app.membership as m')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .leftJoin('app.staff as s', 's.membership_id', 'm.id')
        .select(['m.id', 'u.email', 'u.phone', 's.email as staff_email', 's.phone as staff_phone'])
        .where('m.id', 'in', memberIds)
        .execute();
      for (const a of accounts)
        members.set(a.id, {
          email: a.email ?? a.staff_email ?? null,
          phone: a.phone ?? a.staff_phone ?? null,
        });
    }
    return (guardianId: string | null, membershipId: string | null) =>
      guardianId
        ? (guardians.get(guardianId) ?? { phone: null, email: null })
        : membershipId
          ? (members.get(membershipId) ?? { phone: null, email: null })
          : { phone: null, email: null };
  }

  /** Pushes to every device the member turned on; expired subscriptions are removed. */
  private async push(
    trx: TenantTrx,
    membershipId: string | null,
    kind: NotificationKind,
    params: Record<string, string>,
  ): Promise<'sent' | 'skipped' | 'queued'> {
    if (!membershipId) return 'skipped';
    const subs = await trx
      .selectFrom('app.push_subscription')
      .select(['id', 'endpoint', 'p256dh', 'auth'])
      .where('membership_id', '=', membershipId)
      .execute();
    if (!subs.length) return 'skipped';
    const r = render(kind, params);
    let delivered = false;
    let retry = false;
    for (const sub of subs) {
      const outcome = await this.pushSender
        .send(sub, { title: r.push.title, body: r.push.body, url: r.link, tag: kind })
        .catch(() => 'failed' as const);
      if (outcome === 'gone')
        await trx.deleteFrom('app.push_subscription').where('id', '=', sub.id).execute();
      else if (outcome === 'sent') {
        delivered = true;
        await trx
          .updateTable('app.push_subscription')
          .set({ last_success_at: new Date() })
          .where('id', '=', sub.id)
          .execute();
      } else retry = true;
    }
    return delivered ? 'sent' : retry ? 'queued' : 'skipped';
  }

  /** One in-app warning a day per channel to the people who buy credits. */
  private async warnLowCredits(
    trx: TenantTrx,
    tenantId: string,
    tenant: { name: string; timezone: string },
    channels: Set<CreditChannel>,
  ) {
    const today = localDate(new Date(), tenant.timezone);
    const balances = await this.credits.balances(trx);
    const managers = await this.holders(trx, 'messaging.credits.manage');
    for (const channel of channels) {
      if (!(await this.credits.claimWarning(trx, channel, today))) continue;
      await this.queueForMembers(
        trx,
        tenantId,
        managers.map((membershipId) => ({
          membershipId,
          kind: 'credits_low' as const,
          params: {
            organisation: tenant.name,
            channel: channel === 'sms' ? 'SMS' : 'WhatsApp',
            balance: String(balances[channel]),
          },
          dedupeKey: `credits:${channel}:${today}`,
          channels: ['in_app'],
        })),
      );
    }
  }

  /** Active members holding a permission through any role (for operational notices). */
  async holders(trx: TenantTrx, permission: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('app.role_assignment as ra')
      .innerJoin('app.role_permission as rp', (j) =>
        j.onRef('rp.role_id', '=', 'ra.role_id').on('rp.permission_key', '=', permission),
      )
      .innerJoin('app.role as r', 'r.id', 'ra.role_id')
      .innerJoin('app.membership as m', 'm.id', 'ra.membership_id')
      .select('ra.membership_id')
      .distinct()
      .where('r.enabled', '=', true)
      .where('m.status', '=', 'active')
      .execute();
    return rows.map((r) => r.membership_id);
  }

  /**
   * Queues messages addressed to members (staff, students and parents with accounts):
   * in-app rows are delivered at once, the rest wait for `flush`. The dedupe key gets
   * the member appended, so a retried caller never notifies twice.
   */
  async queueForMembers(
    trx: TenantTrx,
    tenantId: string,
    items: readonly {
      /** Null for a guardian without an account: paid channels and email only. */
      membershipId: string | null;
      kind: NotificationKind;
      params: Record<string, string>;
      dedupeKey: string;
      channels: readonly AlertChannel[];
      studentId?: string | null;
      guardianId?: string | null;
      link?: string | null;
    }[],
  ): Promise<number> {
    const rows = items.flatMap((i) =>
      i.channels
        .filter((channel) => i.membershipId || (channel !== 'in_app' && channel !== 'push'))
        .map((channel) => ({
          tenant_id: tenantId,
          kind: i.kind,
          channel,
          guardian_id: i.guardianId ?? null,
          membership_id: i.membershipId,
          student_id: i.studentId ?? null,
          params: JSON.stringify(i.params),
          dedupe_key: `${i.dedupeKey}:${i.membershipId ?? i.guardianId}`,
          link: i.link ?? render(i.kind, i.params).link,
          ...(channel === 'in_app' ? { status: 'sent' as const, sent_at: new Date() } : {}),
        })),
    );
    let n = 0;
    for (let i = 0; i < rows.length; i += 1000) {
      const inserted = await trx
        .insertInto('app.notification')
        .values(rows.slice(i, i + 1000))
        .onConflict((oc) => oc.columns(['tenant_id', 'dedupe_key', 'channel']).doNothing())
        .returning('id')
        .execute();
      n += inserted.length;
    }
    return n;
  }

  /**
   * Queues absence alerts (and corrections) for a register change. Returns how many
   * rows were queued; the caller kicks the sender after commit.
   */
  async queueAttendance(
    trx: TenantTrx,
    tenant: { tenantId: string; name: string },
    session: AlertSession,
    changes: readonly AttendanceChangeForAlert[],
  ): Promise<number> {
    const settings = await trx.selectFrom('app.attendance_setting').selectAll().executeTakeFirst();
    const alertStatuses: string[] = settings?.alert_statuses ?? ['absent'];
    const channels: AlertChannel[] = settings?.alert_channels ?? ['in_app', 'sms'];
    if (session.kind === 'period' && !(settings?.alert_period_absence ?? false)) return 0;

    const alerts = changes.filter((c) => c.from !== c.to && alertStatuses.includes(c.to));
    const corrections = changes.filter(
      (c) => c.from && c.from !== c.to && alertStatuses.includes(c.from),
    );
    if (!alerts.length && !corrections.length) return 0;

    // A correction only goes where an alert went (keys are att:<session>:<student>:<status>:<guardian>).
    const told = new Set<string>();
    if (corrections.length) {
      const sentBefore = await trx
        .selectFrom('app.notification')
        .select('dedupe_key')
        .where('dedupe_key', 'like', `att:${session.id}:%`)
        .where('status', 'in', ['sent', 'queued'])
        .execute();
      for (const n of sentBefore) {
        const [, , student, status] = n.dedupe_key.split(':');
        told.add(`${student}:${status}`);
      }
    }
    const wanted = [
      ...alerts.map((c) => ({
        c,
        kind: 'attendance_alert' as const,
        key: `att:${session.id}:${c.studentId}:${c.to}`,
      })),
      ...corrections
        .filter((c) => told.has(`${c.studentId}:${c.from}`))
        .map((c) => ({
          c,
          kind: 'attendance_corrected' as const,
          key: `attfix:${session.id}:${c.studentId}:${c.from}`,
        })),
    ];
    if (!wanted.length) return 0;

    const ids = [...new Set(wanted.map((w) => w.c.studentId))];
    const people = await trx
      .selectFrom('app.student_guardian as sg')
      .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
      .innerJoin('app.student as s', 's.id', 'sg.student_id')
      .select([
        'sg.student_id',
        's.full_name',
        'g.id as guardian_id',
        'g.membership_id',
        'g.phone',
        'g.email',
      ])
      .where('sg.student_id', 'in', ids)
      .execute();

    const rows = [];
    for (const w of wanted) {
      for (const p of people.filter((x) => x.student_id === w.c.studentId)) {
        const params: Record<string, string> = {
          organisation: tenant.name,
          // First name only: alerts go over SMS (ADR 0008 §9).
          student: p.full_name.split(/\s+/)[0] ?? p.full_name,
          date: session.onDate,
          status: w.kind === 'attendance_alert' ? w.c.to : (w.c.from ?? ''),
          ...(session.periodName ? { period: session.periodName } : {}),
          ...(session.subjectName ? { subject: session.subjectName } : {}),
        };
        for (const channel of channels) {
          if ((channel === 'in_app' || channel === 'push') && !p.membership_id) continue;
          if ((channel === 'sms' || channel === 'whatsapp') && !p.phone) continue;
          if (channel === 'email' && !p.email) continue;
          rows.push({
            tenant_id: tenant.tenantId,
            kind: w.kind,
            channel,
            guardian_id: p.guardian_id,
            membership_id: p.membership_id,
            student_id: w.c.studentId,
            params: JSON.stringify(params),
            dedupe_key: `${w.key}:${p.guardian_id}`,
            ...(channel === 'in_app' ? { status: 'sent' as const, sent_at: new Date() } : {}),
          });
        }
      }
    }
    if (!rows.length) return 0;
    const inserted = await trx
      .insertInto('app.notification')
      .values(rows)
      .onConflict((oc) => oc.columns(['tenant_id', 'dedupe_key', 'channel']).doNothing())
      .returning('id')
      .execute();
    return inserted.length;
  }
  /**
   * Queues one message per guardian of each student and channel (fee reminders and
   * receipts, ADR 0010). The dedupe key gets the guardian appended, so the same
   * reminder stage never reaches a guardian twice.
   */
  async queueForGuardians(
    trx: TenantTrx,
    tenantId: string,
    items: readonly {
      studentId: string;
      kind: NotificationKind;
      params: Record<string, string>;
      dedupeKey: string;
      channels: readonly AlertChannel[];
    }[],
  ): Promise<number> {
    if (!items.length) return 0;
    const ids = [...new Set(items.map((i) => i.studentId))];
    const people: {
      student_id: string;
      full_name: string;
      guardian_id: string;
      membership_id: string | null;
      phone: string | null;
      email: string | null;
    }[] = [];
    for (let i = 0; i < ids.length; i += 1000)
      people.push(
        ...(await trx
          .selectFrom('app.student_guardian as sg')
          .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
          .innerJoin('app.student as s', 's.id', 'sg.student_id')
          .select([
            'sg.student_id',
            's.full_name',
            'g.id as guardian_id',
            'g.membership_id',
            'g.phone',
            'g.email',
          ])
          .where('sg.student_id', 'in', ids.slice(i, i + 1000))
          .execute()),
      );
    const rows = [];
    for (const item of items)
      for (const p of people.filter((x) => x.student_id === item.studentId))
        for (const channel of item.channels) {
          if ((channel === 'in_app' || channel === 'push') && !p.membership_id) continue;
          if ((channel === 'sms' || channel === 'whatsapp') && !p.phone) continue;
          if (channel === 'email' && !p.email) continue;
          rows.push({
            tenant_id: tenantId,
            kind: item.kind,
            channel,
            guardian_id: p.guardian_id,
            membership_id: p.membership_id,
            student_id: item.studentId,
            params: JSON.stringify({
              ...item.params,
              student: p.full_name.split(/\s+/)[0] ?? p.full_name,
            }),
            dedupe_key: `${item.dedupeKey}:${p.guardian_id}`,
            ...(channel === 'in_app' ? { status: 'sent' as const, sent_at: new Date() } : {}),
          });
        }
    let n = 0;
    for (let i = 0; i < rows.length; i += 1000) {
      const inserted = await trx
        .insertInto('app.notification')
        .values(rows.slice(i, i + 1000))
        .onConflict((oc) => oc.columns(['tenant_id', 'dedupe_key', 'channel']).doNothing())
        .returning('id')
        .execute();
      n += inserted.length;
    }
    return n;
  }
}
