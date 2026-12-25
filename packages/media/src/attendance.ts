/** Online-class auto-attendance (ADR 0012 §9). */
export interface Interval {
  from: Date;
  /** null: still connected (counted up to the window end). */
  to: Date | null;
}

export interface LiveAttendanceRules {
  /** Share of the class a student must attend to count as present. */
  minPresencePercent: number;
  /** A later first join makes a present student late. */
  lateAfterMinutes: number;
}

export const DEFAULT_LIVE_RULES: LiveAttendanceRules = {
  minPresencePercent: 50,
  lateAfterMinutes: 10,
};

/** Seconds inside [start, end] covered by the union of the intervals (overlaps count once). */
export function presenceSeconds(intervals: readonly Interval[], start: Date, end: Date): number {
  const s = start.getTime();
  const e = end.getTime();
  const parts = intervals
    .map((i) => [Math.max(s, i.from.getTime()), Math.min(e, (i.to ?? end).getTime())] as const)
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curA = -1;
  let curB = -1;
  for (const [a, b] of parts) {
    if (a > curB) {
      if (curB > curA) total += curB - curA;
      curA = a;
      curB = b;
    } else curB = Math.max(curB, b);
  }
  if (curB > curA) total += curB - curA;
  return Math.round(total / 1000);
}

/**
 * present / late / absent for one student. The class length is the shorter of the
 * scheduled and the actual length, so a class ended early does not mark everyone absent.
 */
export function liveMark(
  intervals: readonly Interval[],
  classStart: Date,
  classEnd: Date,
  scheduledMinutes: number | null,
  rules: LiveAttendanceRules = DEFAULT_LIVE_RULES,
): { status: 'present' | 'late' | 'absent'; seconds: number; firstJoin: Date | null } {
  const seconds = presenceSeconds(intervals, classStart, classEnd);
  const actual = Math.max(1, (classEnd.getTime() - classStart.getTime()) / 1000);
  const length = scheduledMinutes ? Math.min(actual, scheduledMinutes * 60) : actual;
  const first = intervals.length
    ? new Date(Math.min(...intervals.map((i) => i.from.getTime())))
    : null;
  if (seconds < (length * rules.minPresencePercent) / 100)
    return { status: 'absent', seconds, firstJoin: first };
  const late =
    first !== null && first.getTime() - classStart.getTime() > rules.lateAfterMinutes * 60_000;
  return { status: late ? 'late' : 'present', seconds, firstJoin: first };
}
