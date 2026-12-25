import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { TicketPriority } from '@edusaas/db';
import { badRequest, conflict, notFound } from '@edusaas/http';
import { validateCalendar, WEEKDAYS, type SupportCalendar } from '@edusaas/sla';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import { SubscriptionsService } from '../billing/subscriptions.service';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { ERROR_LOOKUP, type ErrorLookup } from './infra';
import { SlaService } from './sla.service';
import { TenantInfoService } from './tenant-info.service';
import { OPEN_STATUSES, ticketNumber } from './tickets.service';

/** Editable support settings and their bounds. */
export const SETTING_BOUNDS: Record<string, [number, number]> = {
  auto_close_days: [1, 60],
  reopen_days: [0, 60],
  data_request_due_days: [1, 90],
  deletion_cooloff_days: [0, 60],
  export_retention_days: [1, 30],
  deleted_export_retention_days: [1, 90],
};

export interface CalendarInput {
  name: string;
  country: string | null;
  isCountryDefault: boolean;
  hours: SupportCalendar['hours'];
}

export interface PolicyInput {
  name: string;
  planKey: string | null;
  country: string | null;
  tenantId: string | null;
  calendarKey: string | null;
  channels: string[];
  firstResponseMinutes: number;
  p1ResponseMinutes: number;
  p1Always: boolean;
  resolutionMinutes: number | null;
}

function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

interface Bucket {
  tickets: number;
  responded: number[];
  breached: number;
  csat: number[];
}

const summarise = (b: Bucket) => {
  const r = [...b.responded].sort((x, y) => x - y);
  return {
    tickets: b.tickets,
    medianFirstResponseMinutes: percentile(r, 50),
    p90FirstResponseMinutes: percentile(r, 90),
    breachRate: b.tickets ? b.breached / b.tickets : 0,
    csatResponses: b.csat.length,
    csatAverage: b.csat.length ? b.csat.reduce((a, c) => a + c, 0) / b.csat.length : null,
    csatPositive: b.csat.length ? b.csat.filter((s) => s >= 4).length / b.csat.length : null,
  };
};

/** Support configuration, the SLA report and the tenant context panel (ADR 0006 §3–5). */
@Injectable()
export class SupportAdminService {
  private readonly logger = new Logger('SupportAdmin');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    @Inject(ERROR_LOOKUP) private readonly errors: ErrorLookup,
    private readonly sla: SlaService,
    private readonly info: TenantInfoService,
    private readonly subscriptions: SubscriptionsService,
    private readonly audit: PlatformAudit,
  ) {}

  // ---------------------------------------------------------------- settings

  async settings() {
    const rows = await this.db
      .selectFrom('platform.support_setting')
      .select(['key', 'value'])
      .execute();
    return Object.fromEntries(
      rows.filter((r) => r.key in SETTING_BOUNDS).map((r) => [r.key, r.value]),
    );
  }

  async saveSettings(me: StaffContext, values: Record<string, number>) {
    for (const [k, v] of Object.entries(values)) {
      const b = SETTING_BOUNDS[k];
      if (!b) throw badRequest('unknown_setting', `Unknown setting ${k}`);
      if (!Number.isInteger(v) || v < b[0] || v > b[1])
        throw badRequest('invalid_setting', `${k} must be between ${b[0]} and ${b[1]}`);
    }
    const now = this.clock.now();
    for (const [k, v] of Object.entries(values))
      await this.db
        .insertInto('platform.support_setting')
        .values({ key: k, value: JSON.stringify(v) as never, updated_at: now })
        .onConflict((oc) =>
          oc.column('key').doUpdateSet({ value: JSON.stringify(v) as never, updated_at: now }),
        )
        .execute();
    await this.audit.record(me, { action: 'support.settings_changed', metadata: values });
    return this.settings();
  }

  // ---------------------------------------------------------------- calendars

  async calendars() {
    const [cals, holidays] = await Promise.all([
      this.db.selectFrom('platform.support_calendar').selectAll().orderBy('key').execute(),
      this.db.selectFrom('platform.support_holiday').selectAll().orderBy('day').execute(),
    ]);
    return cals.map((c) => ({
      key: c.key,
      name: c.name,
      country: c.country,
      isCountryDefault: c.is_country_default,
      hours: c.hours,
      holidays: holidays
        .filter((h) => h.calendar_key === c.key)
        .map((h) => ({
          day: typeof h.day === 'string' ? h.day : h.day.toISOString().slice(0, 10),
          name: h.name,
        })),
    }));
  }

  async saveCalendar(me: StaffContext, key: string, c: CalendarInput) {
    for (const d of Object.keys(c.hours))
      if (!(WEEKDAYS as readonly string[]).includes(d))
        throw badRequest('invalid_calendar', `Unknown day ${d}`);
    const problems = validateCalendar({ hours: c.hours, holidays: [] });
    if (problems.length) throw badRequest('invalid_calendar', problems.join('; '), { problems });
    if (c.isCountryDefault && !c.country)
      throw badRequest('invalid_calendar', 'A country default needs a country');
    const now = this.clock.now();
    await this.db.transaction().execute(async (trx) => {
      if (c.isCountryDefault)
        await trx
          .updateTable('platform.support_calendar')
          .set({ is_country_default: false, updated_at: now })
          .where('country', '=', c.country)
          .where('key', '!=', key)
          .execute();
      const row = {
        name: c.name,
        country: c.country,
        is_country_default: c.isCountryDefault,
        hours: JSON.stringify(c.hours),
        updated_at: now,
      };
      await trx
        .insertInto('platform.support_calendar')
        .values({ key, ...row })
        .onConflict((oc) => oc.column('key').doUpdateSet(row))
        .execute();
    });
    this.sla.invalidate();
    await this.audit.record(me, {
      action: 'support.calendar_saved',
      target: { type: 'support_calendar', id: key },
      metadata: { hours: c.hours },
    });
    return (await this.calendars()).find((x) => x.key === key)!;
  }

  async addHoliday(me: StaffContext, key: string, day: string, name: string) {
    const cal = await this.db
      .selectFrom('platform.support_calendar')
      .select('key')
      .where('key', '=', key)
      .executeTakeFirst();
    if (!cal) throw notFound('Calendar');
    await this.db
      .insertInto('platform.support_holiday')
      .values({ calendar_key: key, day, name })
      .onConflict((oc) => oc.columns(['calendar_key', 'day']).doUpdateSet({ name }))
      .execute();
    this.sla.invalidate();
    await this.audit.record(me, {
      action: 'support.holiday_added',
      target: { type: 'support_calendar', id: key },
      metadata: { day, name },
    });
    return { ok: true };
  }

  async removeHoliday(me: StaffContext, key: string, day: string) {
    await this.db
      .deleteFrom('platform.support_holiday')
      .where('calendar_key', '=', key)
      .where('day', '=', sql<Date>`${day}::date`)
      .execute();
    this.sla.invalidate();
    await this.audit.record(me, {
      action: 'support.holiday_removed',
      target: { type: 'support_calendar', id: key },
      metadata: { day },
    });
    return { ok: true };
  }

  // ---------------------------------------------------------------- SLA policies

  async policies() {
    const rows = await this.db
      .selectFrom('platform.sla_policy as p')
      .leftJoin('platform.tenant_directory as t', 't.tenant_id', 'p.tenant_id')
      .selectAll('p')
      .select('t.name as tenant_name')
      .orderBy('p.tenant_id', 'desc')
      .orderBy('p.plan_key')
      .orderBy('p.country')
      .execute();
    return rows.map((p) => ({
      id: p.id,
      name: p.name,
      planKey: p.plan_key,
      country: p.country,
      tenantId: p.tenant_id,
      tenantName: p.tenant_name,
      calendarKey: p.calendar_key,
      channels: p.channels,
      firstResponseMinutes: p.first_response_minutes,
      p1ResponseMinutes: p.p1_response_minutes,
      p1Always: p.p1_24x7,
      resolutionMinutes: p.resolution_minutes,
      updatedAt: p.updated_at,
    }));
  }

  async savePolicy(me: StaffContext, id: string | null, p: PolicyInput) {
    if (p.calendarKey) {
      const cal = await this.db
        .selectFrom('platform.support_calendar')
        .select('key')
        .where('key', '=', p.calendarKey)
        .executeTakeFirst();
      if (!cal) throw badRequest('invalid_calendar', 'Unknown support calendar');
    }
    if (p.tenantId) {
      const t = await this.db
        .selectFrom('platform.tenant_directory')
        .select('tenant_id')
        .where('tenant_id', '=', p.tenantId)
        .executeTakeFirst();
      if (!t) throw badRequest('invalid_tenant', 'Unknown organisation');
    }
    const row = {
      name: p.name,
      plan_key: p.planKey,
      country: p.country,
      tenant_id: p.tenantId,
      calendar_key: p.calendarKey,
      channels: p.channels,
      first_response_minutes: p.firstResponseMinutes,
      p1_response_minutes: p.p1ResponseMinutes,
      p1_24x7: p.p1Always,
      resolution_minutes: p.resolutionMinutes,
      updated_at: this.clock.now(),
    };
    let saved: string;
    try {
      if (id) {
        const r = await this.db
          .updateTable('platform.sla_policy')
          .set(row)
          .where('id', '=', id)
          .returning('id')
          .executeTakeFirst();
        if (!r) throw notFound('SLA policy');
        saved = r.id;
      } else
        saved = (
          await this.db
            .insertInto('platform.sla_policy')
            .values(row)
            .returning('id')
            .executeTakeFirstOrThrow()
        ).id;
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict(
          'duplicate_scope',
          'A policy for this plan, country and organisation already exists',
        );
      throw e;
    }
    this.sla.invalidate();
    await this.audit.record(me, {
      action: id ? 'support.sla_policy_changed' : 'support.sla_policy_created',
      target: { type: 'sla_policy', id: saved },
      tenantId: p.tenantId,
      metadata: { ...p },
    });
    return (await this.policies()).find((x) => x.id === saved)!;
  }

  async deletePolicy(me: StaffContext, id: string) {
    const p = await this.db
      .selectFrom('platform.sla_policy')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!p) throw notFound('SLA policy');
    if (!p.plan_key && !p.country && !p.tenant_id)
      throw conflict('default_policy', 'The platform default policy cannot be deleted');
    await this.db
      .updateTable('platform.ticket')
      .set({ sla_policy_id: null })
      .where('sla_policy_id', '=', id)
      .where('status', 'not in', [...OPEN_STATUSES])
      .execute();
    const inUse = await this.db
      .selectFrom('platform.ticket')
      .select('id')
      .where('sla_policy_id', '=', id)
      .executeTakeFirst();
    if (inUse)
      throw conflict('policy_in_use', 'Open tickets still use this policy; change it instead');
    await this.db.deleteFrom('platform.sla_policy').where('id', '=', id).execute();
    this.sla.invalidate();
    await this.audit.record(me, {
      action: 'support.sla_policy_deleted',
      target: { type: 'sla_policy', id },
      tenantId: p.tenant_id,
    });
    return { ok: true };
  }

  // ---------------------------------------------------------------- queues and canned replies

  queues() {
    return this.db.selectFrom('platform.support_queue').selectAll().orderBy('sort').execute();
  }

  async saveQueue(
    me: StaffContext,
    key: string,
    q: {
      name: string;
      tier: 'L1' | 'L2' | 'L3';
      description: string;
      categories: string[];
      active: boolean;
      sort: number;
    },
  ) {
    const row = {
      name: q.name,
      tier: q.tier,
      description: q.description,
      categories: q.categories,
      active: q.active,
      sort: q.sort,
    };
    if (!q.active) {
      const open = await this.db
        .selectFrom('platform.ticket')
        .select('id')
        .where('queue_key', '=', key)
        .where('status', 'in', [...OPEN_STATUSES])
        .executeTakeFirst();
      if (open)
        throw conflict(
          'queue_in_use',
          'Move the open tickets out of this queue before turning it off',
        );
    }
    await this.db
      .insertInto('platform.support_queue')
      .values({ key, ...row })
      .onConflict((oc) => oc.column('key').doUpdateSet(row))
      .execute();
    await this.audit.record(me, {
      action: 'support.queue_saved',
      target: { type: 'support_queue', id: key },
      metadata: row,
    });
    return this.queues();
  }

  canned(all = false) {
    let q = this.db.selectFrom('platform.canned_reply').selectAll().orderBy('title');
    if (!all) q = q.where('active', '=', true);
    return q.execute();
  }

  async saveCanned(
    me: StaffContext,
    id: string | null,
    c: { title: string; body: string; queueKey: string | null; active: boolean },
  ) {
    const row = {
      title: c.title,
      body: c.body,
      queue_key: c.queueKey,
      active: c.active,
      updated_by: me.staffId,
      updated_at: this.clock.now(),
    };
    let saved: string;
    if (id) {
      const r = await this.db
        .updateTable('platform.canned_reply')
        .set(row)
        .where('id', '=', id)
        .returning('id')
        .executeTakeFirst();
      if (!r) throw notFound('Canned reply');
      saved = r.id;
    } else
      saved = (
        await this.db
          .insertInto('platform.canned_reply')
          .values(row)
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    await this.audit.record(me, {
      action: 'support.canned_saved',
      target: { type: 'canned_reply', id: saved },
    });
    return this.db
      .selectFrom('platform.canned_reply')
      .selectAll()
      .where('id', '=', saved)
      .executeTakeFirstOrThrow();
  }

  /** Staff who can work tickets (assignment picker). */
  agents() {
    return this.db
      .selectFrom('platform.staff as s')
      .innerJoin('platform.staff_role as sr', 'sr.staff_id', 's.id')
      .innerJoin('platform.role_permission as rp', 'rp.role_id', 'sr.role_id')
      .select(['s.id', 's.display_name'])
      .distinct()
      .where('s.status', '=', 'active')
      .where('rp.permission_key', '=', 'platform.tickets.work')
      .orderBy('s.display_name')
      .execute();
  }

  // ---------------------------------------------------------------- SLA report

  /** Tickets created in [from, to): first response (business minutes), breach rate, CSAT. */
  async report(from: Date, to: Date) {
    const rows = await this.db
      .selectFrom('platform.ticket')
      .select([
        'id',
        'created_at',
        'first_responded_at',
        'first_response_breached_at',
        'resolution_breached_at',
        'sla_policy_id',
        'priority',
        'country',
        'tenant_timezone',
        'plan_key',
        'queue_key',
        'csat_score',
      ])
      .where('created_at', '>=', from)
      .where('created_at', '<', to)
      .limit(20_000)
      .execute();
    const groups = {
      plan: new Map<string, Bucket>(),
      priority: new Map<string, Bucket>(),
      queue: new Map<string, Bucket>(),
    };
    const total: Bucket = { tickets: 0, responded: [], breached: 0, csat: [] };
    const bucket = (m: Map<string, Bucket>, k: string) => {
      let b = m.get(k);
      if (!b) m.set(k, (b = { tickets: 0, responded: [], breached: 0, csat: [] }));
      return b;
    };
    for (const t of rows) {
      const minutes = await this.sla.minutesToFirstResponse({
        ...t,
        priority: t.priority as TicketPriority,
      });
      const bs = [
        total,
        bucket(groups.plan, t.plan_key ?? 'none'),
        bucket(groups.priority, t.priority),
        bucket(groups.queue, t.queue_key),
      ];
      for (const b of bs) {
        b.tickets++;
        if (minutes !== null) b.responded.push(minutes);
        if (t.first_response_breached_at || t.resolution_breached_at) b.breached++;
        if (t.csat_score !== null) b.csat.push(t.csat_score);
      }
    }
    const open = await this.db
      .selectFrom('platform.ticket')
      .select([
        sql<number>`count(*)::int`.as('open'),
        sql<number>`count(*) filter (where first_response_breached_at is not null or resolution_breached_at is not null)::int`.as(
          'breached',
        ),
      ])
      .where('status', 'in', [...OPEN_STATUSES])
      .executeTakeFirstOrThrow();
    const map = (m: Map<string, Bucket>) =>
      [...m]
        .map(([key, b]) => ({ key, ...summarise(b) }))
        .sort((a, b) => a.key.localeCompare(b.key));
    return {
      from,
      to,
      total: summarise(total),
      byPlan: map(groups.plan),
      byPriority: map(groups.priority),
      byQueue: map(groups.queue),
      openNow: open.open,
      openBreached: open.breached,
    };
  }

  // ---------------------------------------------------------------- tenant context panel

  async context(tenantId: string) {
    const dir = await this.info.directory(tenantId);
    if (!dir) throw notFound('Organisation');
    const [summary, billing, errors, tickets, requests] = await Promise.all([
      this.info.summary(dir.region, tenantId),
      this.subscriptions.overview(tenantId).catch(() => null),
      this.errors.configured
        ? this.errors.recent(dir.region, tenantId).catch((e: Error) => {
            this.logger.warn(`Sentry lookup failed: ${e.message}`);
            return null;
          })
        : Promise.resolve(null),
      this.db
        .selectFrom('platform.ticket')
        .select(['id', 'number', 'subject', 'status', 'priority', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .orderBy('created_at', 'desc')
        .limit(10)
        .execute(),
      this.db
        .selectFrom('platform.data_request')
        .select(['id', 'kind', 'status', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('status', 'not in', ['completed', 'cancelled', 'rejected', 'failed'])
        .execute(),
    ]);
    return {
      tenant: {
        tenantId,
        name: dir.name,
        subdomain: dir.subdomain,
        region: dir.region,
        country: dir.country,
        orgType: dir.org_type,
        status: dir.status,
        planKey: dir.plan_key,
        subscriptionState: dir.subscription_state,
        isDemo: dir.is_demo,
      },
      people: summary
        ? {
            timezone: summary.timezone,
            members: summary.members,
            staff: summary.staff,
            owner: summary.owner,
          }
        : null,
      billing: billing
        ? {
            state: billing.state,
            planName: billing.planName,
            cycle: billing.cycle,
            currentPeriodEnd: billing.currentPeriodEnd,
            trialEndsAt: billing.trialEndsAt,
            overPlanCap: billing.overPlanCap,
            usage: billing.usage,
            openInvoice: billing.openInvoice,
          }
        : null,
      errors: { configured: this.errors.configured, issues: errors },
      tickets: tickets.map((t) => ({ ...t, number: ticketNumber(t.number) })),
      openDataRequests: requests,
    };
  }
}
