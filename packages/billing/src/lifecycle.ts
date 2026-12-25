/**
 * Subscription lifecycle (Flow 1, Flow 2; ADR 0005 §4) as a pure decision: given a
 * subscription's facts and the time, which single step is due? The control plane's
 * billing clock performs it and asks again, so each step is small and idempotent.
 */

export const BILLING_STATES = [
  'trialing',
  'complimentary',
  'active',
  'past_due',
  'read_only',
  'suspended',
  'cancelled',
  'deleted',
] as const;
export type BillingState = (typeof BILLING_STATES)[number];

export interface LifecycleFacts {
  state: BillingState;
  trialEndsAt: Date | null;
  /** End of the paid period; null if the tenant has never paid. */
  currentPeriodEnd: Date | null;
  /** A complimentary grant covers `now`. */
  complimentaryLive: boolean;
  /** Due date of the oldest unpaid renewal invoice (past_due only). */
  pastDueSince: Date | null;
  nextRetryAt: Date | null;
  readOnlySince: Date | null;
  graceDays: number;
  readOnlyDays: number;
}

export type LifecycleAction =
  | { kind: 'none' }
  | { kind: 'start_complimentary' }
  | { kind: 'end_complimentary'; to: 'active' | 'read_only' }
  | { kind: 'end_trial' }
  | { kind: 'renew' }
  | { kind: 'end_cancelled' }
  | { kind: 'retry' }
  | { kind: 'to_read_only'; reason: 'grace_ended' }
  | { kind: 'suspend'; reason: 'read_only_ended' };

const DAY = 86_400_000;

export function lifecycleAction(f: LifecycleFacts, now: Date): LifecycleAction {
  const t = now.getTime();
  if (f.state === 'deleted') return { kind: 'none' };
  if (f.complimentaryLive)
    return f.state === 'complimentary' ? { kind: 'none' } : { kind: 'start_complimentary' };
  switch (f.state) {
    case 'complimentary':
      // A paid tenant whose period lapsed during the grant renews on the next step.
      return { kind: 'end_complimentary', to: f.currentPeriodEnd ? 'active' : 'read_only' };
    case 'trialing':
      return f.trialEndsAt && t >= f.trialEndsAt.getTime()
        ? { kind: 'end_trial' }
        : { kind: 'none' };
    case 'active':
      return f.currentPeriodEnd && t >= f.currentPeriodEnd.getTime()
        ? { kind: 'renew' }
        : { kind: 'none' };
    case 'cancelled':
      return !f.currentPeriodEnd || t >= f.currentPeriodEnd.getTime()
        ? { kind: 'end_cancelled' }
        : { kind: 'none' };
    case 'past_due':
      if (f.nextRetryAt && t >= f.nextRetryAt.getTime()) return { kind: 'retry' };
      if (f.pastDueSince && t >= f.pastDueSince.getTime() + f.graceDays * DAY)
        return { kind: 'to_read_only', reason: 'grace_ended' };
      return { kind: 'none' };
    case 'read_only':
      return f.readOnlySince && t >= f.readOnlySince.getTime() + f.readOnlyDays * DAY
        ? { kind: 'suspend', reason: 'read_only_ended' }
        : { kind: 'none' };
    default:
      return { kind: 'none' };
  }
}

/** Retry times after a failed renewal: day 1, 3 and 7 by default (draft "Dunning"). */
export function retrySchedule(dueAt: Date, days: readonly number[] = [1, 3, 7]): Date[] {
  return [...days].sort((a, b) => a - b).map((d) => new Date(dueAt.getTime() + d * DAY));
}

/** The next retry strictly after `after`, or null when retries are used up. */
export function nextRetry(
  dueAt: Date,
  after: Date,
  days: readonly number[] = [1, 3, 7],
): Date | null {
  return retrySchedule(dueAt, days).find((d) => d.getTime() > after.getTime()) ?? null;
}

/** States in which the tenant has paid for the time it is using. */
export const PAID_STATES: readonly BillingState[] = ['active', 'past_due', 'cancelled'];
