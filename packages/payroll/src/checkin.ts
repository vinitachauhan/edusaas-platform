/** Staff check-in rules (ADR 0013 §1): geofence distance, late and half-day marks. */

const R = 6_371_000;
const rad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in metres. */
export function distanceM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const a =
    Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Reported accuracy counts in the person's favour, up to this much. */
export const ACCURACY_ALLOWANCE_M = 50;

export interface Fence {
  latitude: number;
  longitude: number;
  radiusM: number;
}

export interface Fix {
  latitude: number;
  longitude: number;
  accuracyM: number;
}

export function fenceCheck(fence: Fence, fix: Fix | null) {
  if (!fix) return { inside: false, distanceM: null as number | null };
  const d = distanceM(fence.latitude, fence.longitude, fix.latitude, fix.longitude);
  const slack = Math.min(Math.max(0, fix.accuracyM), ACCURACY_ALLOWANCE_M);
  return { inside: d - slack <= fence.radiusM, distanceM: Math.round(d) };
}

/** Minutes after midnight for "HH:MM" or "HH:MM:SS". */
export const minutesOf = (time: string) => {
  const [h = 0, m = 0] = time.split(':').map(Number);
  return h * 60 + m;
};

export interface ShiftRule {
  startsAt: string;
  graceMinutes: number;
  fullDayMinutes: number | null;
}

/** Minutes late for a check-in at local minute-of-day; 0 within the grace period. */
export function lateMinutes(shift: ShiftRule | null, localMinute: number): number {
  if (!shift) return 0;
  const late = localMinute - minutesOf(shift.startsAt);
  return late > shift.graceMinutes ? late : 0;
}

/** The day's status after check-out. */
export function statusAfterCheckOut(
  shift: ShiftRule | null,
  current: 'present' | 'late',
  workedMinutes: number,
): 'present' | 'late' | 'half_day' {
  if (shift?.fullDayMinutes && workedMinutes < shift.fullDayMinutes) return 'half_day';
  return current;
}
