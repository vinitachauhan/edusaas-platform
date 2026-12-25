import { DateTime } from 'luxon';

/**
 * Support SLA business time (ADR 0006 §4).
 *
 * Support hours are wall-clock hours in the tenant's own timezone, for example
 * Mon–Sat 10:00–18:00 in Asia/Kolkata or America/Los_Angeles. Holidays are local
 * dates. Daylight-saving changes are handled by resolving every opening and closing
 * time in the zone on its own day, so a US "10:00" is 10:00 local before and after
 * the clocks change.
 */

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** "HH:MM" local opening and closing times; closing must be after opening. "24:00" ends the day. */
export type Interval = readonly [string, string];

export interface SupportCalendar {
  hours: Partial<Record<Weekday, readonly Interval[]>>;
  /** Local dates (YYYY-MM-DD) with no support hours. */
  holidays: readonly string[];
}

/** Round-the-clock support (Enterprise P1): every minute counts, holidays included. */
export const ALWAYS_OPEN = '24x7' as const;
export type Schedule = SupportCalendar | typeof ALWAYS_OPEN;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$|^24:00$/;
const MINUTE = 60_000;
/** No support hours for this long means a misconfigured calendar, not a slow week. */
const MAX_DAYS = 400;

export class CalendarError extends Error {}

function minutesOf(hhmm: string): number {
  if (!TIME.test(hhmm)) throw new CalendarError(`Invalid time "${hhmm}" (use HH:MM)`);
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
}

/** Checks a calendar's shape. Returns problems, so the console can show them all at once. */
export function validateCalendar(cal: SupportCalendar): string[] {
  const problems: string[] = [];
  let any = false;
  for (const day of Object.keys(cal.hours)) {
    if (!(WEEKDAYS as readonly string[]).includes(day)) {
      problems.push(`Unknown day "${day}"`);
      continue;
    }
    const intervals = [...(cal.hours[day as Weekday] ?? [])]
      .map(([a, b]) => {
        try {
          return [minutesOf(a), minutesOf(b)] as const;
        } catch (e) {
          problems.push(`${day}: ${(e as Error).message}`);
          return null;
        }
      })
      .filter((x): x is readonly [number, number] => x !== null)
      .sort((x, y) => x[0] - y[0]);
    for (let i = 0; i < intervals.length; i++) {
      const [s, e] = intervals[i]!;
      if (e <= s) problems.push(`${day}: closing time must be after opening time`);
      if (i > 0 && s < intervals[i - 1]![1]) problems.push(`${day}: hours overlap`);
      any = true;
    }
  }
  if (!any) problems.push('A calendar needs support hours on at least one day');
  for (const h of cal.holidays) {
    if (!DateTime.fromISO(h, { zone: 'utc' }).isValid || !/^\d{4}-\d{2}-\d{2}$/.test(h))
      problems.push(`Invalid holiday date "${h}"`);
  }
  return problems;
}

export function isValidTimezone(tz: string): boolean {
  return DateTime.local().setZone(tz).isValid;
}

function zoneOrThrow(tz: string): string {
  if (!isValidTimezone(tz)) throw new CalendarError(`Unknown timezone "${tz}"`);
  return tz;
}

/** The open intervals (as UTC instants) of one local day. */
function openIntervals(day: DateTime, cal: SupportCalendar): Array<[number, number]> {
  const iso = day.toISODate()!;
  if (cal.holidays.includes(iso)) return [];
  const weekday = WEEKDAYS[day.weekday - 1]!;
  const out: Array<[number, number]> = [];
  for (const [a, b] of cal.hours[weekday] ?? []) {
    const am = minutesOf(a);
    const bm = minutesOf(b);
    // fromObject in the zone resolves each wall-clock time on its own day (DST-safe).
    const at = (m: number) =>
      m === 24 * 60
        ? day.plus({ days: 1 }).startOf('day').toMillis()
        : day
            .set({ hour: Math.floor(m / 60), minute: m % 60, second: 0, millisecond: 0 })
            .toMillis();
    const s = at(am);
    const e = at(bm);
    if (e > s) out.push([s, e]);
  }
  return out.sort((x, y) => x[0] - y[0]);
}

/** Walks open intervals from `from`, calling `visit(start, end)` until it returns false. */
function walk(
  from: Date,
  cal: SupportCalendar,
  tz: string,
  visit: (start: number, end: number) => boolean,
): void {
  let day = DateTime.fromJSDate(from, { zone: zoneOrThrow(tz) }).startOf('day');
  const fromMs = from.getTime();
  for (let i = 0; i < MAX_DAYS; i++) {
    for (const [s, e] of openIntervals(day, cal)) {
      if (e <= fromMs) continue;
      if (!visit(Math.max(s, fromMs), e)) return;
    }
    day = day.plus({ days: 1 }).startOf('day');
  }
  throw new CalendarError(`No support hours in the next ${MAX_DAYS} days`);
}

/** The instant `minutes` business minutes after `start`. Zero minutes gives the next open moment. */
export function addBusinessMinutes(
  start: Date,
  minutes: number,
  schedule: Schedule,
  tz: string,
): Date {
  if (!Number.isFinite(minutes) || minutes < 0) throw new CalendarError('Minutes must be ≥ 0');
  if (schedule === ALWAYS_OPEN) return new Date(start.getTime() + minutes * MINUTE);
  let left = minutes * MINUTE;
  let result = start.getTime();
  walk(start, schedule, tz, (s, e) => {
    if (e - s >= left) {
      result = s + left;
      return false;
    }
    left -= e - s;
    return true;
  });
  return new Date(result);
}

/** Business minutes between two instants (0 if `b` is not after `a`). */
export function businessMinutesBetween(a: Date, b: Date, schedule: Schedule, tz: string): number {
  if (b.getTime() <= a.getTime()) return 0;
  if (schedule === ALWAYS_OPEN) return Math.floor((b.getTime() - a.getTime()) / MINUTE);
  let total = 0;
  const end = b.getTime();
  walk(a, schedule, tz, (s, e) => {
    if (s >= end) return false;
    total += Math.min(e, end) - s;
    return e < end;
  });
  return Math.floor(total / MINUTE);
}

export function isOpen(at: Date, schedule: Schedule, tz: string): boolean {
  if (schedule === ALWAYS_OPEN) return true;
  const day = DateTime.fromJSDate(at, { zone: zoneOrThrow(tz) }).startOf('day');
  const t = at.getTime();
  return openIntervals(day, schedule).some(([s, e]) => t >= s && t < e);
}

// ------------------------------------------------------------------ SLA clock

/**
 * One SLA timer's stored state. It runs in segments: `segmentStart` is when the current
 * running segment began; `elapsedMinutes` are business minutes used by earlier segments;
 * `pausedAt` is set while waiting on the tenant.
 */
export interface SlaClock {
  segmentStart: Date;
  elapsedMinutes: number;
  pausedAt: Date | null;
}

export const startClock = (at: Date): SlaClock => ({
  segmentStart: at,
  elapsedMinutes: 0,
  pausedAt: null,
});

export function pauseClock(c: SlaClock, at: Date, schedule: Schedule, tz: string): SlaClock {
  if (c.pausedAt) return c;
  return {
    segmentStart: c.segmentStart,
    elapsedMinutes: c.elapsedMinutes + businessMinutesBetween(c.segmentStart, at, schedule, tz),
    pausedAt: at,
  };
}

export function resumeClock(c: SlaClock, at: Date): SlaClock {
  if (!c.pausedAt) return c;
  return { segmentStart: at, elapsedMinutes: c.elapsedMinutes, pausedAt: null };
}

/** When a target of `targetMinutes` falls due; null while paused. */
export function dueAt(
  c: SlaClock,
  targetMinutes: number,
  schedule: Schedule,
  tz: string,
): Date | null {
  if (c.pausedAt) return null;
  return addBusinessMinutes(
    c.segmentStart,
    Math.max(0, targetMinutes - c.elapsedMinutes),
    schedule,
    tz,
  );
}

/** Business minutes used so far, at `at`. */
export function usedMinutes(c: SlaClock, at: Date, schedule: Schedule, tz: string): number {
  if (c.pausedAt) return c.elapsedMinutes;
  return c.elapsedMinutes + businessMinutesBetween(c.segmentStart, at, schedule, tz);
}

// ------------------------------------------------------------------ policies

export type Priority = 'P1' | 'P2' | 'P3' | 'P4';

export interface SlaPolicy {
  id: string;
  planKey: string | null;
  country: string | null;
  tenantId: string | null;
  firstResponseMinutes: number;
  p1ResponseMinutes: number;
  p1Always: boolean;
  resolutionMinutes: number | null;
}

/** Most specific wins: tenant > plan + country > plan > country > platform default (ADR 0006 §4). */
export function resolvePolicy<P extends SlaPolicy>(
  policies: readonly P[],
  t: { tenantId: string | null; planKey: string | null; country: string | null },
): P | null {
  const rank = (p: P): number => {
    if (p.tenantId) return p.tenantId === t.tenantId ? 5 : -1;
    if (p.planKey && p.planKey !== t.planKey) return -1;
    if (p.country && p.country !== t.country) return -1;
    if (p.planKey && p.country) return 4;
    if (p.planKey) return 3;
    if (p.country) return 2;
    return 1;
  };
  let best: P | null = null;
  let bestRank = 0;
  for (const p of policies) {
    const r = rank(p);
    if (r > bestRank) {
      best = p;
      bestRank = r;
    }
  }
  return best;
}

/** The first-response target and whether it counts round the clock. */
export function responseTarget(
  policy: SlaPolicy,
  priority: Priority,
): { minutes: number; always: boolean } {
  return priority === 'P1'
    ? { minutes: policy.p1ResponseMinutes, always: policy.p1Always }
    : { minutes: policy.firstResponseMinutes, always: false };
}

/** The draft's default support hours: Mon–Sat 10:00–18:00. */
export const DEFAULT_HOURS: SupportCalendar['hours'] = {
  mon: [['10:00', '18:00']],
  tue: [['10:00', '18:00']],
  wed: [['10:00', '18:00']],
  thu: [['10:00', '18:00']],
  fri: [['10:00', '18:00']],
  sat: [['10:00', '18:00']],
};

/** Formats business minutes for people: "1 h 30 min", "2 business days" is left to the UI. */
export function formatMinutes(m: number): string {
  const h = Math.floor(m / 60);
  const min = m % 60;
  if (h === 0) return `${min} min`;
  return min ? `${h} h ${min} min` : `${h} h`;
}
