/**
 * Timetable clash rules (ADR 0008 §1). Clashes compare clock times, not period ids,
 * because two bell schedules in one branch can overlap.
 */

/** 'HH:MM' or 'HH:MM:SS' → minutes after midnight. */
export function toMinutes(t: string): number {
  const [h, m] = t.split(':');
  return Number(h) * 60 + Number(m);
}

/** Half-open intervals: a period ending at 10:00 does not clash with one starting at 10:00. */
export function timesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return toMinutes(aStart) < toMinutes(bEnd) && toMinutes(bStart) < toMinutes(aEnd);
}

export interface SlotLike {
  id: string;
  weekday: number;
  startsAt: string;
  endsAt: string;
  groupId: string;
  staffId: string | null;
  roomId: string | null;
}

export type ClashReason = 'teacher' | 'room' | 'group';

export interface Clash {
  slotId: string;
  reasons: ClashReason[];
}

/**
 * Slots in `others` that clash with `slot`. `related(a, b)` says whether two groups
 * are the same or one contains the other (a Class 6 assembly and a 6A lesson).
 */
export function findClashes(
  slot: SlotLike,
  others: readonly SlotLike[],
  related: (a: string, b: string) => boolean,
): Clash[] {
  const out: Clash[] = [];
  for (const o of others) {
    if (o.id === slot.id || o.weekday !== slot.weekday) continue;
    if (!timesOverlap(slot.startsAt, slot.endsAt, o.startsAt, o.endsAt)) continue;
    const reasons: ClashReason[] = [];
    if (slot.staffId && slot.staffId === o.staffId) reasons.push('teacher');
    if (slot.roomId && slot.roomId === o.roomId) reasons.push('room');
    if (related(slot.groupId, o.groupId)) reasons.push('group');
    if (reasons.length) out.push({ slotId: o.id, reasons });
  }
  return out;
}

/** Every clashing pair in a set of slots, each pair once. */
export function allClashes(
  slots: readonly SlotLike[],
  related: (a: string, b: string) => boolean,
): { a: string; b: string; reasons: ClashReason[] }[] {
  const out: { a: string; b: string; reasons: ClashReason[] }[] = [];
  for (let i = 0; i < slots.length; i++) {
    const rest = slots.slice(i + 1);
    for (const c of findClashes(slots[i]!, rest, related))
      out.push({ a: slots[i]!.id, b: c.slotId, reasons: c.reasons });
  }
  return out;
}

/** ISO weekday (1 = Monday) of a 'YYYY-MM-DD' date. */
export function isoWeekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}
