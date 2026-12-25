import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { TicketPriority } from '@edusaas/db';
import {
  ALWAYS_OPEN,
  dueAt,
  isValidTimezone,
  pauseClock,
  resolvePolicy,
  resumeClock,
  responseTarget,
  type Schedule,
  type SlaClock,
  type SlaPolicy,
  type SupportCalendar,
  usedMinutes,
} from '@edusaas/sla';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

export interface PolicyRow extends SlaPolicy {
  name: string;
  calendarKey: string | null;
  channels: string[];
}

/** The SLA fields stored on a ticket. */
export interface TicketSla {
  sla_policy_id: string | null;
  sla_segment_start: Date;
  sla_elapsed_minutes: number;
  sla_paused_at: Date | null;
  first_response_due_at: Date | null;
  resolution_due_at: Date | null;
}

interface SlaInput {
  priority: TicketPriority;
  policyId: string | null;
  country: string | null;
  timezone: string;
  firstRespondedAt: Date | null;
}

const CACHE_MS = 30_000;
const DEFAULT_TZ = 'Asia/Kolkata';

/** SLA policies, support calendars and the ticket clock (ADR 0006 §4). */
@Injectable()
export class SlaService {
  private cache: {
    at: number;
    policies: PolicyRow[];
    calendars: Map<string, SupportCalendar & { country: string | null; isDefault: boolean }>;
  } | null = null;

  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  /** Call after editing policies, calendars or holidays. */
  invalidate() {
    this.cache = null;
  }

  private async load() {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS) return this.cache;
    const [policies, calendars, holidays] = await Promise.all([
      this.db.selectFrom('platform.sla_policy').selectAll().execute(),
      this.db.selectFrom('platform.support_calendar').selectAll().execute(),
      this.db
        .selectFrom('platform.support_holiday')
        .select(['calendar_key', sql<string>`to_char(day, 'YYYY-MM-DD')`.as('day')])
        .execute(),
    ]);
    this.cache = {
      at: Date.now(),
      policies: policies.map((p) => ({
        id: p.id,
        name: p.name,
        planKey: p.plan_key,
        country: p.country,
        tenantId: p.tenant_id,
        calendarKey: p.calendar_key,
        channels: p.channels,
        firstResponseMinutes: p.first_response_minutes,
        p1ResponseMinutes: p.p1_response_minutes,
        p1Always: p.p1_24x7,
        resolutionMinutes: p.resolution_minutes,
      })),
      calendars: new Map(
        calendars.map((c) => [
          c.key,
          {
            hours: c.hours as SupportCalendar['hours'],
            holidays: holidays.filter((h) => h.calendar_key === c.key).map((h) => h.day),
            country: c.country,
            isDefault: c.is_country_default,
          },
        ]),
      ),
    };
    return this.cache;
  }

  async policyFor(t: { tenantId: string | null; planKey: string | null; country: string | null }) {
    return resolvePolicy((await this.load()).policies, t);
  }

  async policyById(id: string | null) {
    if (!id) return null;
    return (await this.load()).policies.find((p) => p.id === id) ?? null;
  }

  /** The policy's calendar, else the country's default calendar, else India's. */
  async calendarFor(policy: PolicyRow | null, country: string | null): Promise<SupportCalendar> {
    const { calendars } = await this.load();
    const byKey = policy?.calendarKey ? calendars.get(policy.calendarKey) : undefined;
    const byCountry = [...calendars.values()].find((c) => c.isDefault && c.country === country);
    const fallback = calendars.get('in_default') ?? [...calendars.values()][0];
    const c = byKey ?? byCountry ?? fallback;
    if (!c) return { hours: {}, holidays: [] };
    return { hours: c.hours, holidays: c.holidays };
  }

  /** The schedule the ticket's clock runs on: round the clock for P1 under a 24x7 policy. */
  async scheduleFor(
    policy: PolicyRow | null,
    priority: TicketPriority,
    country: string | null,
  ): Promise<Schedule> {
    if (policy && priority === 'P1' && policy.p1Always) return ALWAYS_OPEN;
    return this.calendarFor(policy, country);
  }

  static timezone(tz: string | null | undefined) {
    return tz && isValidTimezone(tz) ? tz : DEFAULT_TZ;
  }

  private async dues(clock: SlaClock, i: SlaInput, policy: PolicyRow | null) {
    if (!policy) return { first: null, resolution: null };
    const tz = SlaService.timezone(i.timezone);
    const schedule = await this.scheduleFor(policy, i.priority, i.country);
    const target = responseTarget(policy, i.priority).minutes;
    return {
      first: i.firstRespondedAt ? null : dueAt(clock, target, schedule, tz),
      resolution: policy.resolutionMinutes
        ? dueAt(clock, policy.resolutionMinutes, schedule, tz)
        : null,
    };
  }

  /** A new ticket's clock, started at `at`. */
  async start(
    at: Date,
    i: Omit<SlaInput, 'policyId' | 'firstRespondedAt'> & {
      tenantId: string | null;
      planKey: string | null;
    },
  ): Promise<TicketSla> {
    const policy = await this.policyFor(i);
    const clock: SlaClock = { segmentStart: at, elapsedMinutes: 0, pausedAt: null };
    const d = await this.dues(
      clock,
      { ...i, policyId: policy?.id ?? null, firstRespondedAt: null },
      policy,
    );
    return {
      sla_policy_id: policy?.id ?? null,
      sla_segment_start: at,
      sla_elapsed_minutes: 0,
      sla_paused_at: null,
      first_response_due_at: d.first,
      resolution_due_at: d.resolution,
    };
  }

  private clockOf(t: {
    sla_segment_start: Date;
    sla_elapsed_minutes: number;
    sla_paused_at: Date | null;
  }): SlaClock {
    return {
      segmentStart: t.sla_segment_start,
      elapsedMinutes: t.sla_elapsed_minutes,
      pausedAt: t.sla_paused_at,
    };
  }

  /** Waiting on the tenant (or resolved): the clock stops and due times are cleared. */
  async pause(
    t: { sla_segment_start: Date; sla_elapsed_minutes: number; sla_paused_at: Date | null },
    at: Date,
    i: SlaInput,
  ): Promise<Partial<TicketSla>> {
    if (t.sla_paused_at) return {};
    const policy = await this.policyById(i.policyId);
    const schedule = await this.scheduleFor(policy, i.priority, i.country);
    const c = pauseClock(this.clockOf(t), at, schedule, SlaService.timezone(i.timezone));
    return {
      sla_elapsed_minutes: c.elapsedMinutes,
      sla_paused_at: c.pausedAt,
      first_response_due_at: null,
      resolution_due_at: null,
    };
  }

  /** Back from waiting: resumes with the minutes that were left. */
  async resume(
    t: { sla_segment_start: Date; sla_elapsed_minutes: number; sla_paused_at: Date | null },
    at: Date,
    i: SlaInput,
  ): Promise<Partial<TicketSla>> {
    if (!t.sla_paused_at) return {};
    const policy = await this.policyById(i.policyId);
    const c = resumeClock(this.clockOf(t), at);
    const d = await this.dues(c, i, policy);
    return {
      sla_segment_start: c.segmentStart,
      sla_paused_at: null,
      first_response_due_at: d.first,
      resolution_due_at: d.resolution,
    };
  }

  /**
   * Priority, policy or first-response changes: minutes already used carry over and the
   * due times are recomputed from now.
   */
  async recompute(
    t: { sla_segment_start: Date; sla_elapsed_minutes: number; sla_paused_at: Date | null },
    at: Date,
    before: SlaInput,
    after: SlaInput,
  ): Promise<Partial<TicketSla>> {
    if (t.sla_paused_at) return { sla_policy_id: after.policyId };
    const oldPolicy = await this.policyById(before.policyId);
    const oldSchedule = await this.scheduleFor(oldPolicy, before.priority, before.country);
    const used = usedMinutes(
      this.clockOf(t),
      at,
      oldSchedule,
      SlaService.timezone(before.timezone),
    );
    const clock: SlaClock = { segmentStart: at, elapsedMinutes: used, pausedAt: null };
    const d = await this.dues(clock, after, await this.policyById(after.policyId));
    return {
      sla_policy_id: after.policyId,
      sla_segment_start: at,
      sla_elapsed_minutes: used,
      first_response_due_at: d.first,
      resolution_due_at: d.resolution,
    };
  }

  /** Business minutes from a ticket's creation to its first response (SLA report). */
  async minutesToFirstResponse(t: {
    created_at: Date;
    first_responded_at: Date | null;
    sla_policy_id: string | null;
    priority: TicketPriority;
    country: string | null;
    tenant_timezone: string;
  }): Promise<number | null> {
    if (!t.first_responded_at) return null;
    const policy = await this.policyById(t.sla_policy_id);
    const schedule = await this.scheduleFor(policy, t.priority, t.country);
    return usedMinutes(
      { segmentStart: t.created_at, elapsedMinutes: 0, pausedAt: null },
      t.first_responded_at,
      schedule,
      SlaService.timezone(t.tenant_timezone),
    );
  }
}
