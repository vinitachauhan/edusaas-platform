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
import { NotificationsService } from '../notifications/notifications.service';
import { REPORTS } from '../reports/catalogue';
import { ReportsService } from '../reports/reports.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { type Conversation, chatNames, notifyChat } from './chat-notify';
import { UploadsService } from './uploads';

const REMIND_AHEAD_MS = 24 * 3600_000;

/**
 * The communication clock (ADR 0011 §3, §7, §9, §10, §12). Once per tick and per
 * organisation it sends chat notifications held for office hours, PTM reminders a day
 * ahead, due scheduled reports; it removes uploads never attached and visitor entries
 * past retention. Each step is idempotent, and one organisation's failure stops no one.
 */
@Injectable()
export class CommsClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('CommsClock');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    private readonly db: TenantDb,
    private readonly notifications: NotificationsService,
    private readonly uploads: UploadsService,
    private readonly reports: ReportsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.COMMS_TICK_SECONDS > 0) {
      this.timer = setInterval(() => {
        if (!this.running) this.running = this.tick().finally(() => (this.running = null));
      }, this.env.COMMS_TICK_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.running;
  }

  async tick(now = new Date()) {
    // Every database: the shared one and each dedicated one (ADR 0015 section 2).
    const rows = {
      rows: (
        await this.pools.tenantsWithWork(async (db) =>
          (
            await sql<{
              tenant_id: string;
            }>`select tenant_id from app.comms_tick_tenants()`.execute(db)
          ).rows.map((r) => r.tenant_id),
        )
      ).map((tenant_id) => ({ tenant_id })),
    };
    const out = {
      tenants: 0,
      chats: 0,
      reminders: 0,
      reports: 0,
      files: 0,
      visitors: 0,
      failed: 0,
    };
    for (const { tenant_id } of rows.rows) {
      try {
        const r = await this.tickTenant(tenant_id, now);
        out.tenants++;
        out.chats += r.chats;
        out.reminders += r.reminders;
        out.reports += r.reports;
        out.files += r.files;
        out.visitors += r.visitors;
      } catch (e) {
        out.failed++;
        this.logger.error(`Comms tick failed for ${tenant_id}: ${(e as Error).message}`);
      }
    }
    return out;
  }

  async tickTenant(tenantId: string, now = new Date()) {
    const chats = await this.heldChats(tenantId, now);
    const reminders = await this.ptmReminders(tenantId, now);
    const reports = await this.reports.runDue(tenantId, REPORTS, now);
    const files = await this.db.runAsSystem(tenantId, (trx) => this.uploads.sweepUnattached(trx));
    const visitors = await this.purgeVisitors(tenantId);
    if (chats || reminders) this.notifications.kick(tenantId);
    return { chats, reminders, reports, files, visitors };
  }

  /** Parents' messages sent outside office hours notify the teacher when hours open. */
  private heldChats(tenantId: string, now: Date) {
    return this.db.runAsSystem(tenantId, async (trx) => {
      const due = (await trx
        .selectFrom('app.conversation')
        .selectAll()
        .where('staff_notify_due_at', '<=', now)
        .limit(200)
        .execute()) as (Conversation & { staff_notify_due_at: Date | null })[];
      let sent = 0;
      for (const c of due) {
        // Already read since the message: nothing to tell.
        if (c.staff_read_at && c.last_message_at && c.staff_read_at >= c.last_message_at) {
          await trx
            .updateTable('app.conversation')
            .set({ staff_notify_due_at: null })
            .where('id', '=', c.id)
            .execute();
          continue;
        }
        await notifyChat(
          this.notifications,
          trx,
          tenantId,
          { ...c, staff_notified_at: null },
          'guardian',
          now,
        );
        sent++;
      }
      return sent;
    });
  }

  /** One reminder per booked slot, 24 hours ahead, to the parent who booked it. */
  private ptmReminders(tenantId: string, now: Date) {
    return this.db.runAsSystem(tenantId, async (trx) => {
      const slots = await trx
        .selectFrom('app.ptm_slot as p')
        .innerJoin('app.calendar_event as e', 'e.id', 'p.event_id')
        .innerJoin('app.student as s', 's.id', 'p.student_id')
        .select([
          'p.id',
          'p.event_id',
          'p.starts_at',
          'p.student_id',
          'p.booked_by_membership_id',
          'p.staff_membership_id',
          's.full_name',
        ])
        .where('p.student_id', 'is not', null)
        .where('p.reminded_at', 'is', null)
        .where('e.cancelled_at', 'is', null)
        .where('p.starts_at', '>', now)
        .where('p.starts_at', '<=', new Date(now.getTime() + REMIND_AHEAD_MS))
        .limit(500)
        .execute();
      if (!slots.length) return 0;
      const t = await trx
        .selectFrom('app.tenant')
        .select(['name', 'timezone'])
        .executeTakeFirstOrThrow();
      const names = await chatNames(
        trx,
        slots.map(
          (s) =>
            ({
              staff_membership_id: s.staff_membership_id,
              guardian_membership_id: s.staff_membership_id,
              student_id: s.student_id!,
            }) as Conversation,
        ),
      );
      const fmt = new Intl.DateTimeFormat('en-GB', {
        timeZone: t.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      });
      let n = 0;
      for (const s of slots) {
        if (s.booked_by_membership_id)
          await this.notifications.queueForMembers(trx, tenantId, [
            {
              membershipId: s.booked_by_membership_id,
              studentId: s.student_id,
              kind: 'ptm_reminder',
              params: {
                organisation: t.name,
                teacher: names.member.get(s.staff_membership_id) ?? '',
                student: s.full_name.split(/\s+/)[0] ?? '',
                time: fmt.format(s.starts_at),
                eventId: s.event_id,
              },
              dedupeKey: `ptm_reminder:${s.id}:${s.student_id}`,
              channels: ['in_app', 'push'],
            },
          ]);
        await trx
          .updateTable('app.ptm_slot')
          .set({ reminded_at: now })
          .where('id', '=', s.id)
          .execute();
        n++;
      }
      return n;
    });
  }

  private purgeVisitors(tenantId: string) {
    return this.db.runAsSystem(tenantId, async (trx) => {
      const s = await trx
        .selectFrom('app.ops_setting')
        .select('visitor_retention_days')
        .executeTakeFirst();
      const days = s?.visitor_retention_days ?? 365;
      const old = await trx
        .selectFrom('app.visitor')
        .select(['id', 'photo_file_id'])
        .where('checked_in_at', '<', new Date(Date.now() - days * 86_400_000))
        .limit(1000)
        .execute();
      if (!old.length) return 0;
      for (const v of old) if (v.photo_file_id) await this.uploads.removeFor(trx, v.id);
      await trx
        .deleteFrom('app.visitor')
        .where(
          'id',
          'in',
          old.map((v) => v.id),
        )
        .execute();
      return old.length;
    });
  }
}
