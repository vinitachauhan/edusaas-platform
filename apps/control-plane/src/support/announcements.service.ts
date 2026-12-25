import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { AnnouncementSegment } from '@edusaas/db';
import { badRequest, conflict, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { RegionClient } from '../infra/region.client';
import { renderMarkdown } from './infra';

export interface AnnouncementInput {
  title: string;
  body: string;
  kind: 'info' | 'maintenance' | 'feature';
  channels: Array<'banner' | 'email'>;
  segment: AnnouncementSegment;
  startsAt: Date;
  endsAt: Date | null;
}

interface DirectoryRow {
  tenant_id: string;
  region: 'in' | 'us';
  country: string | null;
  plan_key: string | null;
  org_type: string;
  subscription_state: string | null;
}

/** Empty lists mean "everyone" (ADR 0006 §8). */
export function inSegment(s: AnnouncementSegment, t: DirectoryRow): boolean {
  const has = (list: string[] | undefined, v: string | null) =>
    !list?.length || (v !== null && list.includes(v));
  return (
    has(s.regions, t.region) &&
    has(s.countries, t.country) &&
    has(s.plans, t.plan_key) &&
    has(s.orgTypes, t.org_type) &&
    has(s.states, t.subscription_state) &&
    has(s.tenantIds, t.tenant_id)
  );
}

const MAX_ATTEMPTS = 5;

/** In-app banners and emails to all tenants or a segment (ADR 0006 §8). */
@Injectable()
export class AnnouncementsService {
  private readonly logger = new Logger('Announcements');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  private directory() {
    return this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'region', 'country', 'plan_key', 'org_type', 'subscription_state'])
      .where('status', 'in', ['active', 'suspended'])
      .execute();
  }

  async reach(segment: AnnouncementSegment) {
    const all = await this.directory();
    return { tenants: all.filter((t) => inSegment(segment, t)).length, of: all.length };
  }

  list() {
    return this.db
      .selectFrom('platform.announcement as a')
      .select((eb) => [
        'a.id',
        'a.title',
        'a.kind',
        'a.channels',
        'a.segment',
        'a.starts_at',
        'a.ends_at',
        'a.published_at',
        'a.cancelled_at',
        'a.emailed_at',
        'a.created_at',
        eb
          .selectFrom('platform.announcement_delivery as d')
          .select((e) => e.fn.countAll<number>().as('n'))
          .whereRef('d.announcement_id', '=', 'a.id')
          .where('d.status', '=', 'sent')
          .as('sent'),
        eb
          .selectFrom('platform.announcement_delivery as d')
          .select((e) => e.fn.countAll<number>().as('n'))
          .whereRef('d.announcement_id', '=', 'a.id')
          .where('d.status', '=', 'failed')
          .as('failed'),
      ])
      .orderBy('a.created_at', 'desc')
      .limit(200)
      .execute();
  }

  async get(id: string) {
    const a = await this.db
      .selectFrom('platform.announcement')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Announcement');
    const deliveries = await this.db
      .selectFrom('platform.announcement_delivery as d')
      .leftJoin('platform.tenant_directory as t', 't.tenant_id', 'd.tenant_id')
      .select([
        'd.tenant_id',
        't.name',
        'd.status',
        'd.recipients',
        'd.attempts',
        'd.error',
        'd.updated_at',
      ])
      .where('d.announcement_id', '=', id)
      .orderBy('d.updated_at', 'desc')
      .limit(500)
      .execute();
    return { ...a, html: renderMarkdown(a.body), reach: await this.reach(a.segment), deliveries };
  }

  async save(me: StaffContext, id: string | null, i: AnnouncementInput) {
    if (i.endsAt && i.endsAt <= i.startsAt)
      throw badRequest('invalid_window', 'The end must be after the start');
    const now = this.clock.now();
    if (id) {
      const cur = await this.db
        .selectFrom('platform.announcement')
        .select(['published_at'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!cur) throw notFound('Announcement');
      if (cur.published_at)
        throw conflict(
          'already_published',
          'A published announcement cannot be edited. Cancel it and create a new one.',
        );
    }
    const values = {
      title: i.title,
      body: i.body,
      kind: i.kind,
      channels: i.channels,
      segment: JSON.stringify(i.segment) as never,
      starts_at: i.startsAt,
      ends_at: i.endsAt,
      updated_at: now,
    };
    const row = id
      ? await this.db
          .updateTable('platform.announcement')
          .set(values)
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirstOrThrow()
      : await this.db
          .insertInto('platform.announcement')
          .values({ ...values, created_by: me.staffId, created_at: now } as never)
          .returning('id')
          .executeTakeFirstOrThrow();
    return this.get(row.id);
  }

  async publish(me: StaffContext, id: string) {
    const a = await this.db
      .selectFrom('platform.announcement')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound('Announcement');
    if (a.published_at) return this.get(id);
    if (a.cancelled_at) throw conflict('cancelled', 'This announcement was cancelled');
    await this.db
      .updateTable('platform.announcement')
      .set({ published_at: this.clock.now(), updated_at: this.clock.now() })
      .where('id', '=', id)
      .execute();
    await this.audit.record(me, {
      action: 'announcement.published',
      target: { type: 'announcement', id },
      metadata: { title: a.title, channels: a.channels, segment: a.segment },
    });
    if (a.channels.includes('email') && a.starts_at <= this.clock.now()) await this.deliver(id);
    return this.get(id);
  }

  async cancel(me: StaffContext, id: string) {
    const r = await this.db
      .updateTable('platform.announcement')
      .set({ cancelled_at: this.clock.now(), updated_at: this.clock.now() })
      .where('id', '=', id)
      .where('cancelled_at', 'is', null)
      .executeTakeFirst();
    if (!r.numUpdatedRows) throw notFound('Announcement');
    await this.audit.record(me, {
      action: 'announcement.cancelled',
      target: { type: 'announcement', id },
    });
    return this.get(id);
  }

  /** Banners live now for one tenant (the region caches this for 60 s). */
  async liveFor(tenantId: string) {
    const now = this.clock.now();
    const rows = await this.db
      .selectFrom('platform.announcement')
      .select(['id', 'title', 'body', 'kind', 'segment', 'ends_at'])
      .where('published_at', 'is not', null)
      .where('cancelled_at', 'is', null)
      .where('starts_at', '<=', now)
      .where((eb) => eb.or([eb('ends_at', 'is', null), eb('ends_at', '>', now)]))
      .where(sql<boolean>`'banner' = any(channels)`)
      .execute();
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'region', 'country', 'plan_key', 'org_type', 'subscription_state'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!t) return [];
    return rows
      .filter((a) => (!a.ends_at || a.ends_at > now) && inSegment(a.segment, t))
      .map((a) => ({
        id: a.id,
        title: a.title,
        kind: a.kind,
        html: renderMarkdown(a.body),
        endsAt: a.ends_at,
        dismissible: a.kind !== 'maintenance',
      }));
  }

  /** Emails the owners of every tenant in the segment, through their region; idempotent per tenant. */
  async deliver(id: string): Promise<{ sent: number; failed: number }> {
    const a = await this.db
      .selectFrom('platform.announcement')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a || !a.published_at || a.cancelled_at || !a.channels.includes('email'))
      return { sent: 0, failed: 0 };
    const targets = (await this.directory()).filter((t) => inSegment(a.segment, t));
    const done = new Map(
      (
        await this.db
          .selectFrom('platform.announcement_delivery')
          .select(['tenant_id', 'status', 'attempts'])
          .where('announcement_id', '=', id)
          .execute()
      ).map((d) => [d.tenant_id, d]),
    );
    let sent = 0;
    let failed = 0;
    for (const t of targets) {
      const d = done.get(t.tenant_id);
      if (d && (d.status === 'sent' || d.status === 'skipped' || d.attempts >= MAX_ATTEMPTS))
        continue;
      try {
        const r = await this.regions.call<{ recipients: number }>(
          t.region,
          'POST',
          `/internal/v1/platform/tenants/${t.tenant_id}/announcements/deliver`,
          {
            announcementId: id,
            title: a.title,
            body: a.body,
            kind: a.kind,
          },
        );
        await this.upsertDelivery(
          id,
          t.tenant_id,
          r.recipients ? 'sent' : 'skipped',
          r.recipients,
          null,
        );
        sent++;
      } catch (e) {
        await this.upsertDelivery(id, t.tenant_id, 'failed', 0, (e as Error).message.slice(0, 500));
        failed++;
      }
    }
    if (!failed)
      await this.db
        .updateTable('platform.announcement')
        .set({ emailed_at: this.clock.now() })
        .where('id', '=', id)
        .execute();
    return { sent, failed };
  }

  private async upsertDelivery(
    announcementId: string,
    tenantId: string,
    status: 'sent' | 'failed' | 'skipped',
    recipients: number,
    error: string | null,
  ) {
    await this.db
      .insertInto('platform.announcement_delivery')
      .values({
        announcement_id: announcementId,
        tenant_id: tenantId,
        status,
        recipients,
        attempts: 1,
        error,
        updated_at: this.clock.now(),
      })
      .onConflict((oc) =>
        oc.columns(['announcement_id', 'tenant_id']).doUpdateSet((eb) => ({
          status,
          recipients,
          error,
          attempts: eb('platform.announcement_delivery.attempts', '+', 1),
          updated_at: this.clock.now(),
        })),
      )
      .execute();
  }

  /** Clock: announcements whose email is due (published, started, not fully sent). */
  async deliverDue(): Promise<number> {
    const due = await this.db
      .selectFrom('platform.announcement')
      .select(['id', 'channels'])
      .where('published_at', 'is not', null)
      .where('cancelled_at', 'is', null)
      .where('emailed_at', 'is', null)
      .where('starts_at', '<=', this.clock.now())
      .execute();
    let n = 0;
    for (const a of due.filter((x) => x.channels.includes('email'))) {
      try {
        n += (await this.deliver(a.id)).sent;
      } catch (e) {
        this.logger.error(`Delivering ${a.id} failed: ${(e as Error).message}`);
      }
    }
    return n;
  }
}
