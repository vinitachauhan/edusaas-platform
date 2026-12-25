/** Recording lifecycle (ADR 0012 §7): hot for 14 days, deleted after 90 (or 180), warned 10 days before. */
export const HOT_DAYS = 14;
export const RETENTION_DAYS = 90;
export const EXTENDED_EXTRA_DAYS = 90;
export const WARN_DAYS_BEFORE = 10;

const DAY = 86_400_000;

/**
 * When a recording's media go. With the add-on feature, one extra period. Never
 * sooner than 10 days after a warning, so nobody loses a recording unwarned.
 */
export function deleteAtFor(endedAt: Date, extended: boolean, warnedAt: Date | null): Date {
  const days = RETENTION_DAYS + (extended ? EXTENDED_EXTRA_DAYS : 0);
  let at = endedAt.getTime() + days * DAY;
  if (warnedAt) at = Math.max(at, warnedAt.getTime() + WARN_DAYS_BEFORE * DAY);
  return new Date(at);
}

export interface LifecycleInput {
  endedAt: Date;
  deleteAt: Date;
  warnedAt: Date | null;
  tier: 'hot' | 'infrequent';
  mediaDeletedAt: Date | null;
}

export interface LifecycleDue {
  moveTier: boolean;
  warn: boolean;
  remove: boolean;
}

/** What the live clock should do now. Deletion needs a warning first. */
export function lifecycleDue(r: LifecycleInput, now: Date): LifecycleDue {
  if (r.mediaDeletedAt) return { moveTier: false, warn: false, remove: false };
  const t = now.getTime();
  const warnAt = r.deleteAt.getTime() - WARN_DAYS_BEFORE * DAY;
  return {
    moveTier: r.tier === 'hot' && t >= r.endedAt.getTime() + HOT_DAYS * DAY,
    warn: !r.warnedAt && t >= warnAt,
    remove: !!r.warnedAt && t >= r.deleteAt.getTime(),
  };
}

/** Whole days left before deletion (0 on the day). */
export function daysLeft(deleteAt: Date, now: Date): number {
  return Math.max(0, Math.ceil((deleteAt.getTime() - now.getTime()) / DAY));
}
