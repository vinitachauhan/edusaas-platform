import { zonedTimeToUtc } from './attendance';
import { addDays } from './fees';
import { localDate } from './time';
import { isoWeekday, toMinutes } from './timetable';

/**
 * Communication rules shared by the API and the web app (ADR 0011): SMS segments
 * and credits, office hours, PTM slots, report schedules and audiences.
 */

// ---------------------------------------------------------------- SMS segments

/** The GSM 03.38 basic set; the extension set costs two characters each. */
const GSM7_BASIC =
  '@\u00a3$\u00a5\u00e8\u00e9\u00f9\u00ec\u00f2\u00c7\n\u00d8\u00f8\r\u00c5\u00e5\u0394_\u03a6\u0393\u039b\u03a9\u03a0\u03a8\u03a3\u0398\u039e\u00c6\u00e6\u00df\u00c9 !"#\u00a4%&\'()*+,-./0123456789:;<=>?\u00a1ABCDEFGHIJKLMNOPQRSTUVWXYZ\u00c4\u00d6\u00d1\u00dc\u00a7\u00bfabcdefghijklmnopqrstuvwxyz\u00e4\u00f6\u00f1\u00fc\u00e0';
const GSM7_EXT = '^{}\\[~]|\u20ac\f';
const BASIC = new Set(GSM7_BASIC);
const EXT = new Set(GSM7_EXT);

export interface SmsSize {
  encoding: 'gsm7' | 'ucs2';
  /** Characters as the network counts them (GSM-7 septets or UCS-2 code units). */
  length: number;
  segments: number;
}

/**
 * How many SMS segments a text takes: GSM-7 is 160 characters in one segment or 153
 * per segment when split; anything outside GSM-7 sends as UCS-2, 70 or 67.
 */
export function smsSize(text: string): SmsSize {
  let septets = 0;
  let gsm = true;
  for (const ch of text) {
    if (BASIC.has(ch)) septets += 1;
    else if (EXT.has(ch)) septets += 2;
    else {
      gsm = false;
      break;
    }
  }
  if (gsm) {
    const segments = septets === 0 ? 1 : septets <= 160 ? 1 : Math.ceil(septets / 153);
    return { encoding: 'gsm7', length: septets, segments };
  }
  const units = text.length; // UTF-16 code units, which is what UCS-2 counts
  const segments = units <= 70 ? 1 : Math.ceil(units / 67);
  return { encoding: 'ucs2', length: units, segments };
}

/** Credits one message costs on a paid channel: SMS per segment, WhatsApp one each. */
export function creditCost(channel: 'sms' | 'whatsapp', text: string): number {
  return channel === 'sms' ? smsSize(text).segments : 1;
}

// ---------------------------------------------------------------- office hours

export interface WeeklyWindow {
  /** 1 = Monday ... 7 = Sunday (ISO). */
  weekday: number;
  /** HH:MM, tenant time zone. */
  start: string;
  end: string;
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Problems with a list of windows, or an empty list when it is fine. */
export function validateWindows(windows: readonly WeeklyWindow[]): string[] {
  const errors: string[] = [];
  if (windows.length > 21) errors.push('At most 21 windows');
  windows.forEach((w, i) => {
    if (!Number.isInteger(w.weekday) || w.weekday < 1 || w.weekday > 7)
      errors.push(`Window ${i + 1}: weekday must be 1 to 7`);
    if (!HHMM.test(w.start) || !HHMM.test(w.end))
      errors.push(`Window ${i + 1}: times must be HH:MM`);
    else if (toMinutes(w.end) <= toMinutes(w.start))
      errors.push(`Window ${i + 1}: the end must be after the start`);
  });
  return errors;
}

/** Is `at` inside one of the windows? No windows means always open. */
export function isOpen(windows: readonly WeeklyWindow[], at: Date, timeZone: string): boolean {
  if (!windows.length) return true;
  const day = localDate(at, timeZone);
  const weekday = isoWeekday(day);
  const minutes = localMinutes(at, timeZone);
  return windows.some(
    (w) => w.weekday === weekday && minutes >= toMinutes(w.start) && minutes < toMinutes(w.end),
  );
}

/** When the next window opens after `at` (now, if already open); null if there are none. */
export function nextOpening(
  windows: readonly WeeklyWindow[],
  at: Date,
  timeZone: string,
): Date | null {
  if (!windows.length || isOpen(windows, at, timeZone)) return windows.length ? at : null;
  const today = localDate(at, timeZone);
  for (let offset = 0; offset <= 7; offset++) {
    const day = addDays(today, offset);
    const weekday = isoWeekday(day);
    const starts = windows
      .filter((w) => w.weekday === weekday)
      .map((w) => zonedTimeToUtc(day, w.start, timeZone))
      .filter((d) => d > at)
      .sort((a, b) => a.getTime() - b.getTime());
    if (starts[0]) return starts[0];
  }
  return null;
}

function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0);
  const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
  return h * 60 + m;
}

// ---------------------------------------------------------------- PTM slots

/** Back-to-back slots of `minutes` from start to end; a part-slot at the end is dropped. */
export function ptmSlots(start: Date, end: Date, minutes: number): { start: Date; end: Date }[] {
  const out: { start: Date; end: Date }[] = [];
  const step = minutes * 60_000;
  for (let t = start.getTime(); t + step <= end.getTime() && out.length < 200; t += step)
    out.push({ start: new Date(t), end: new Date(t + step) });
  return out;
}

// ---------------------------------------------------------------- report schedules

export interface ScheduleTiming {
  frequency: 'daily' | 'weekly' | 'monthly';
  weekday?: number | null;
  monthDay?: number | null;
  hour: number;
}

/** The first run strictly after `after`, at `hour`:00 in the tenant's time zone. */
export function nextRunAt(s: ScheduleTiming, after: Date, timeZone: string): Date {
  const hh = `${String(s.hour).padStart(2, '0')}:00`;
  let day = localDate(after, timeZone);
  for (let i = 0; i < 400; i++, day = addDays(day, 1)) {
    if (s.frequency === 'weekly' && isoWeekday(day) !== s.weekday) continue;
    if (s.frequency === 'monthly' && Number(day.slice(8, 10)) !== s.monthDay) continue;
    const at = zonedTimeToUtc(day, hh, timeZone);
    if (at > after) return at;
  }
  throw new Error('No next run found');
}

// ---------------------------------------------------------------- audiences

export const AUDIENCE_KINDS = ['staff', 'students', 'parents'] as const;
export type Audience = (typeof AUDIENCE_KINDS)[number];

/** Does an item for `audience` (empty = everyone) reach someone who is `kinds`? */
export function audienceIncludes(audience: readonly Audience[], kinds: readonly Audience[]) {
  return audience.length === 0 || audience.some((a) => kinds.includes(a));
}
