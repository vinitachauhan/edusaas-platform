import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { localDate } from '@edusaas/domain';
import { deleteAtFor, lifecycleDue } from '@edusaas/media';
import { API_ENV, type ApiEnv } from '../env';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { NotificationsService } from '../notifications/notifications.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import {
  LiveService,
  MANAGE,
  mediaPrefix,
  RETENTION_FEATURE,
  type SessionRow,
  TIMEOUT_AFTER_END_MS,
} from './live.service';

/**
 * The live clock (ADR 0012 §4, §5, §7). Per organisation and tick: closes classes left
 * running long after their period, alerts on tracks that failed QC, keeps delete dates
 * in step with the retention add-on, marks the infrequent tier at 14 days, warns 10
 * days before deletion and deletes the media on the date. Every step is idempotent.
 */
@Injectable()
export class LiveClockService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('LiveClock');
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<unknown> | null = null;

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    private readonly db: TenantDb,
    private readonly live: LiveService,
    private readonly notifications: NotificationsService,
  ) {}

  onApplicationBootstrap() {
    if (this.env.LIVE_TICK_SECONDS > 0) {
      this.timer = setInterval(() => {
        if (!this.running) this.running = this.tick().finally(() => (this.running = null));
      }, this.env.LIVE_TICK_SECONDS * 1000);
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
            await sql<{ tenant_id: string }>`select tenant_id from app.live_tick_tenants()`.execute(
              db,
            )
          ).rows.map((r) => r.tenant_id),
        )
      ).map((tenant_id) => ({ tenant_id })),
    };
    const out = { tenants: 0, timedOut: 0, alerts: 0, tiered: 0, warned: 0, deleted: 0, failed: 0 };
    for (const { tenant_id } of rows.rows) {
      try {
        const r = await this.tickTenant(tenant_id, now);
        out.tenants++;
        out.timedOut += r.timedOut;
        out.alerts += r.alerts;
        out.tiered += r.tiered;
        out.warned += r.warned;
        out.deleted += r.deleted;
      } catch (e) {
        out.failed++;
        this.logger.error(`Live tick failed for ${tenant_id}: ${(e as Error).message}`);
      }
    }
    return out;
  }

  async tickTenant(tenantId: string, now: Date) {
    const r = { timedOut: 0, alerts: 0, tiered: 0, warned: 0, deleted: 0 };

    // 1. Classes nobody ended.
    const stale = await this.db.runAsSystem(tenantId, (trx) =>
      trx
        .selectFrom('app.live_session')
        .select('id')
        .where('status', '=', 'live')
        .where('scheduled_end', '<', new Date(now.getTime() - TIMEOUT_AFTER_END_MS))
        .execute(),
    );
    for (const { id } of stale) {
      const egress = await this.db.runAsSystem(tenantId, async (trx) => {
        const s = await this.live.session(trx, id, true);
        if (s.status !== 'live') return null;
        return this.live.closeIn(trx, s, 'timeout', null, now);
      });
      if (egress) {
        await this.live.afterClose(id, egress);
        r.timedOut++;
      }
    }

    const tenant = await this.db.runAsSystem(tenantId, (trx) =>
      trx
        .selectFrom('app.tenant')
        .select(['name', 'timezone', 'features'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow(),
    );
    const extended = !!(tenant.features as string[] | null)?.includes(RETENTION_FEATURE);

    // 2. Tracks that failed: the raw file is kept, people are told.
    r.alerts = await this.db.runAsSystem(tenantId, async (trx) => {
      const failed = await trx
        .selectFrom('app.media_track as m')
        .innerJoin('app.live_session as s', 's.id', 'm.session_id')
        .select(['m.id', 'm.kind', 'm.session_id', 's.on_date', 's.group_id'])
        .where('m.status', 'in', ['qc_failed', 'failed'])
        .where('m.alerted_at', 'is', null)
        .execute();
      if (!failed.length) return 0;
      const managers = await this.notifications.holders(trx, MANAGE);
      for (const t of failed) {
        await this.notifications.queueForMembers(
          trx,
          tenantId,
          managers.map((membershipId) => ({
            membershipId,
            kind: 'recording_failed' as const,
            params: {
              organisation: tenant.name,
              track: t.kind,
              date: t.on_date,
              sessionId: t.session_id,
            },
            dedupeKey: `recording_failed:${t.id}`,
            channels: ['in_app', 'email'],
          })),
        );
        await trx
          .updateTable('app.media_track')
          .set({ alerted_at: now })
          .where('id', '=', t.id)
          .execute();
      }
      return failed.length;
    });

    // 3. Retention.
    const sessions = await this.db.runAsSystem(tenantId, (trx) =>
      trx
        .selectFrom('app.live_session')
        .selectAll()
        .where('status', '=', 'ended')
        .where('recording', '=', true)
        .where('media_deleted_at', 'is', null)
        .execute(),
    );
    for (const row of sessions) {
      const s = row as SessionRow;
      // The add-on bought after a warning moves deletion well past it: warn again then.
      const plain = deleteAtFor(s.ended_at!, extended, null);
      const rewarn = !!s.warned_at && plain.getTime() > s.warned_at.getTime() + 11 * 86_400_000;
      const warnedAt = rewarn ? null : s.warned_at;
      const deleteAt = deleteAtFor(s.ended_at!, extended, warnedAt);
      const due = lifecycleDue(
        { endedAt: s.ended_at!, deleteAt, warnedAt, tier: s.tier, mediaDeletedAt: null },
        now,
      );
      if (due.remove) {
        await this.storage.deletePrefix(mediaPrefix(tenantId, s.id));
        await this.db.runAsSystem(tenantId, async (trx) => {
          await trx
            .updateTable('app.media_track')
            .set({ status: 'deleted', raw_key: null, encoded_key: null, updated_at: now })
            .where('session_id', '=', s.id)
            .execute();
          await trx.deleteFrom('app.board_event').where('session_id', '=', s.id).execute();
          await trx.deleteFrom('app.live_chat').where('session_id', '=', s.id).execute();
          await trx
            .updateTable('app.live_session')
            .set({ media_deleted_at: now, delete_at: deleteAt })
            .where('id', '=', s.id)
            .execute();
        });
        r.deleted++;
        continue;
      }
      await this.db.runAsSystem(tenantId, async (trx) => {
        const set: Partial<{ delete_at: Date; tier: 'infrequent'; warned_at: Date | null }> = {};
        if (s.delete_at?.getTime() !== deleteAt.getTime()) set.delete_at = deleteAt;
        if (rewarn) set.warned_at = null;
        if (due.moveTier) {
          set.tier = 'infrequent';
          r.tiered++;
        }
        if (due.warn) {
          await this.warn(trx, tenantId, tenant, s, deleteAt);
          set.warned_at = now;
          r.warned++;
        }
        if (Object.keys(set).length)
          await trx.updateTable('app.live_session').set(set).where('id', '=', s.id).execute();
      });
    }
    return r;
  }

  /** Day 80: the class's host and the recording managers, in the app and by email. */
  private async warn(
    trx: TenantTrx,
    tenantId: string,
    tenant: { name: string; timezone: string },
    s: SessionRow,
    deleteAt: Date,
  ) {
    const managers = await this.notifications.holders(trx, MANAGE);
    const host = await trx
      .selectFrom('app.membership')
      .select('id')
      .where('user_id', '=', s.started_by_user_id)
      .where('status', '=', 'active')
      .executeTakeFirst();
    const people = [...new Set([...managers, ...(host ? [host.id] : [])])];
    await this.notifications.queueForMembers(
      trx,
      tenantId,
      people.map((membershipId) => ({
        membershipId,
        kind: 'recording_expiring' as const,
        params: {
          organisation: tenant.name,
          date: s.on_date,
          deleteOn: localDate(deleteAt, tenant.timezone),
          sessionId: s.id,
        },
        dedupeKey: `recording_expiring:${s.id}:${deleteAt.toISOString().slice(0, 10)}`,
        channels: ['in_app', 'email'],
      })),
    );
    this.notifications.kick(tenantId);
  }
}
