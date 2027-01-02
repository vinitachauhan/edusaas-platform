/**
 * Subscription state → allowed action classes (IMPLEMENTATION_PLAN §4.5, Q3).
 * Every module checks entitlements before permissions (Flow 3).
 * Plan modules, features, limits and add-ons (Phase 3, ADR 0005 §5).
 */
export const SUBSCRIPTION_STATES = [
  'trialing',
  'complimentary',
  'active',
  'past_due',
  'read_only',
  'suspended',
  'cancelled',
  'deleted',
] as const;
export type SubscriptionState = (typeof SUBSCRIPTION_STATES)[number];

/**
 * `billing`: paying us and managing the subscription, possible until the tenant is deleted.
 * `account`: contacting our support and exercising data-protection rights (ADR 0006 §2),
 * also possible until the tenant is deleted.
 */
export const ACTION_CLASSES = [
  'read',
  'write',
  'export',
  'parent_fee_payment',
  'login',
  'billing',
  'account',
] as const;
export type ActionClass = (typeof ACTION_CLASSES)[number];

const ALL: readonly ActionClass[] = ACTION_CLASSES;

/**
 * `cancelled` means cancelled but still inside the paid period; it keeps full use
 * until the period ends and the tenant moves to read_only.
 * The read_only row follows the suggested answer to Q3 and changes if that answer changes.
 */
export const STATE_ACTIONS: Record<SubscriptionState, readonly ActionClass[]> = {
  trialing: ALL,
  complimentary: ALL,
  active: ALL,
  past_due: ALL,
  cancelled: ALL,
  read_only: ['read', 'export', 'parent_fee_payment', 'login', 'billing', 'account'],
  suspended: ['export', 'login', 'billing', 'account'],
  deleted: [],
};

export function isActionAllowed(state: SubscriptionState, action: ActionClass): boolean {
  return STATE_ACTIONS[state].includes(action);
}

/** Modules every tenant has regardless of plan. */
export const ALWAYS_ON_MODULES = ['core'] as const;

/** Permissions that a read_only tenant still allows because they are parents paying dues (Q3). */
const PARENT_PAYMENT_PERMISSIONS = new Set(['fees.pay']);
/** Permissions that pay us, so a restricted tenant can still get back to active. */
const BILLING_PERMISSIONS = new Set(['tenant.billing.manage']);
/** Contacting support and data-protection requests: never blocked by an unpaid subscription. */
const ACCOUNT_PERMISSIONS = new Set(['support.contact', 'privacy.requests.manage']);

export interface EntitlementInput {
  state: SubscriptionState;
  /** Modules switched on by plan + add-ons (Phase 3). 'all' until plans exist. */
  enabledModules: readonly string[] | 'all';
  permissionKey: string;
  module: string;
  action: 'read' | 'write' | 'export';
}

export type EntitlementResult =
  { allowed: true } | { allowed: false; reason: 'module_not_in_plan' | 'subscription_state' };

/** First check of Flow 3: is this action allowed by plan modules and subscription state? */
export function checkEntitlement(i: EntitlementInput): EntitlementResult {
  const moduleOn =
    i.enabledModules === 'all' ||
    (ALWAYS_ON_MODULES as readonly string[]).includes(i.module) ||
    i.enabledModules.includes(i.module);
  if (!moduleOn) return { allowed: false, reason: 'module_not_in_plan' };
  const actionClass: ActionClass = PARENT_PAYMENT_PERMISSIONS.has(i.permissionKey)
    ? 'parent_fee_payment'
    : BILLING_PERMISSIONS.has(i.permissionKey)
      ? 'billing'
      : ACCOUNT_PERMISSIONS.has(i.permissionKey)
        ? 'account'
        : i.action;
  if (!isActionAllowed(i.state, actionClass))
    return { allowed: false, reason: 'subscription_state' };
  return { allowed: true };
}

// ------------------------------------------------------------------ plans

/** Plan features: switches finer than a module (draft "Plans" table). */
export const PLAN_FEATURES = [
  'custom_roles',
  'period_attendance',
  'class_recordings',
  'analytics',
  'multi_branch',
  'custom_domain',
  'sso',
  'api_access',
  'white_label',
  'dedicated_support',
] as const;
export type PlanFeature = (typeof PLAN_FEATURES)[number];

export const LIMIT_KEYS = ['students', 'staff', 'branches', 'storage_gb'] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];
/** null: no limit (Enterprise, "custom"). */
export type Limits = Record<LimitKey, number | null>;

export interface PlanEntitlements {
  modules: readonly string[];
  features: readonly string[];
  limits: Limits;
}

/** What an add-on grants per unit: modules, features, extra limits. */
export interface AddonGrant {
  modules?: readonly string[];
  features?: readonly string[];
  limits?: Partial<Record<LimitKey, number>>;
}

export interface EffectiveEntitlements extends PlanEntitlements {
  state: SubscriptionState;
}

/** Plan + add-ons (× quantity) → what the tenant may use. Unlimited stays unlimited. */
export function combineEntitlements(
  plan: PlanEntitlements,
  addons: ReadonlyArray<{ grant: AddonGrant; quantity: number }>,
): PlanEntitlements {
  const modules = new Set(plan.modules);
  const features = new Set(plan.features);
  const limits: Limits = { ...plan.limits };
  for (const { grant, quantity } of addons) {
    if (quantity <= 0) continue;
    grant.modules?.forEach((m) => modules.add(m));
    grant.features?.forEach((f) => features.add(f));
    for (const k of LIMIT_KEYS) {
      const extra = grant.limits?.[k];
      if (extra && limits[k] !== null) limits[k] = limits[k]! + extra * quantity;
    }
  }
  return { modules: [...modules].sort(), features: [...features].sort(), limits };
}

/** true when `count` more would exceed the limit. */
export function exceedsLimit(
  limits: Partial<Limits> | null | undefined,
  key: LimitKey,
  nextCount: number,
): boolean {
  const max = limits?.[key];
  return max !== undefined && max !== null && nextCount > max;
}

export interface PlanTemplate extends PlanEntitlements {
  key: string;
  name: string;
  description: string;
  minBilledStudents: number;
}

const SOLO_MODULES = ['core', 'people', 'attendance', 'fees', 'assessment'];
const STARTER_MODULES = [...SOLO_MODULES, 'timetable', 'communication', 'reports'];
const GROWTH_MODULES = [...STARTER_MODULES, 'results', 'online_tests', 'live_classes'];

/**
 * The draft's four plans as starting data. The Super Admin edits plans in the
 * console; these are only seeded once. Modules the draft does not place in a plan
 * (admissions, finance, LMS, HR, payroll, transport, hostel, library, inventory,
 * operations) are in Enterprise until the Super Admin decides otherwise.
 */
export const DEFAULT_PLANS: readonly PlanTemplate[] = [
  {
    key: 'solo',
    name: 'Solo',
    description:
      'For an individual teacher: students, batches, attendance, fees, tests and the parent app.',
    modules: SOLO_MODULES,
    features: [],
    limits: { students: 100, staff: 1, branches: 1, storage_gb: 5 },
    minBilledStudents: 10,
  },
  {
    key: 'starter',
    name: 'Starter',
    description:
      'For tuition academies and small institutes: adds roles, timetable, notices and reports.',
    modules: STARTER_MODULES,
    features: ['custom_roles'],
    limits: { students: 500, staff: 10, branches: 1, storage_gb: 25 },
    minBilledStudents: 25,
  },
  {
    key: 'growth',
    name: 'Growth',
    description:
      'For schools and mid-size institutes: full assessment and results, period attendance, recordings and analytics.',
    modules: GROWTH_MODULES,
    features: ['custom_roles', 'period_attendance', 'class_recordings', 'analytics'],
    limits: { students: 3000, staff: null, branches: 3, storage_gb: 200 },
    minBilledStudents: 100,
  },
  {
    key: 'enterprise',
    name: 'Enterprise',
    description:
      'For school groups and colleges: everything, with multi-branch, custom domain, SSO, API access and dedicated support.',
    modules: [
      ...GROWTH_MODULES,
      'admissions',
      'finance',
      'lms',
      'operations',
      'hr',
      'payroll',
      'transport',
      'hostel',
      'library',
      'inventory',
      'canteen',
    ],
    features: [...PLAN_FEATURES],
    limits: { students: null, staff: null, branches: null, storage_gb: null },
    minBilledStudents: 500,
  },
];
