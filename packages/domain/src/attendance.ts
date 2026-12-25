/**
 * Attendance rules shared by the API and the PWA (ADR 0008 §4–6).
 */

export const ATTENDANCE_STATUSES = ['present', 'absent', 'late', 'half_day', 'excused'] as const;
export type AttendanceStatusValue = (typeof ATTENDANCE_STATUSES)[number];

export interface ServerRecord {
  status: AttendanceStatusValue;
  /** The session version that last changed this record. */
  changedInVersion: number;
}

export interface IncomingRecord {
  studentId: string;
  status: AttendanceStatusValue;
  note?: string | null;
}

export interface RecordConflict {
  studentId: string;
  kept: AttendanceStatusValue;
  yours: AttendanceStatusValue;
}

/**
 * Which incoming records to apply (ADR 0008 §5). A record is applied unless the
 * server's copy changed after the device's base version and now says something
 * else: then the server's value is kept and reported. `baseVersion` is null for a
 * register first created on the device, which has seen no server version.
 */
export function mergeRecords(
  server: ReadonlyMap<string, ServerRecord>,
  incoming: readonly IncomingRecord[],
  baseVersion: number | null,
): { apply: IncomingRecord[]; conflicts: RecordConflict[]; unchanged: number } {
  const base = baseVersion ?? 0;
  const apply: IncomingRecord[] = [];
  const conflicts: RecordConflict[] = [];
  let unchanged = 0;
  for (const r of incoming) {
    const s = server.get(r.studentId);
    if (s && s.changedInVersion > base && s.status !== r.status) {
      conflicts.push({ studentId: r.studentId, kept: s.status, yours: r.status });
      continue;
    }
    if (s && s.status === r.status && r.note === undefined) {
      unchanged++;
      continue;
    }
    apply.push(r);
  }
  return { apply, conflicts, unchanged };
}

/**
 * The UTC instant of a wall-clock time on a date in an IANA timezone, without a
 * timezone library: guess, read back the zone's offset at that instant, correct twice
 * (enough for DST edges).
 */
export function zonedTimeToUtc(date: string, time: string, timeZone: string): Date {
  const [y, mo, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = time.split(':').map(Number) as [number, number];
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  let guess = wanted;
  for (let i = 0; i < 2; i++) guess = wanted - offsetMs(new Date(guess), timeZone);
  return new Date(guess);
}

function offsetMs(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const n = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const asUtc = Date.UTC(n('year'), n('month') - 1, n('day'), n('hour'), n('minute'), n('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

export interface LockSettings {
  dailyLockTime: string;
  periodLockMinutes: number;
}

/**
 * When a register locks (ADR 0008 §6): daily at a time on its own day in the
 * organisation's timezone; a period a number of minutes after it ends.
 */
export function locksAt(
  kind: 'daily' | 'period',
  date: string,
  timeZone: string,
  settings: LockSettings,
  periodEndsAt?: string | null,
): Date {
  if (kind === 'daily') return zonedTimeToUtc(date, settings.dailyLockTime, timeZone);
  const end = zonedTimeToUtc(date, periodEndsAt ?? '23:59', timeZone);
  return new Date(end.getTime() + settings.periodLockMinutes * 60_000);
}

export interface AttendanceSummary {
  total: number;
  present: number;
  absent: number;
  late: number;
  half_day: number;
  excused: number;
  /** Attended share of countable days, one decimal; excused days are not counted. Null with none. */
  percent: number | null;
}

/** Counts by status and the attendance percentage (late counts as attended, a half day as half). */
export function summarise(statuses: readonly AttendanceStatusValue[]): AttendanceSummary {
  const s: AttendanceSummary = {
    total: statuses.length,
    present: 0,
    absent: 0,
    late: 0,
    half_day: 0,
    excused: 0,
    percent: null,
  };
  for (const st of statuses) s[st]++;
  const counted = s.total - s.excused;
  if (counted > 0)
    s.percent = Math.round(((s.present + s.late + s.half_day / 2) / counted) * 1000) / 10;
  return s;
}
