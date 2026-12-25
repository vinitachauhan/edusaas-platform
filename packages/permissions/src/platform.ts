/**
 * Platform (our company's) permissions and roles: requirements draft "Platform
 * roles", IMPLEMENTATION_PLAN §4.3, ADR 0004. A separate catalogue from tenant
 * permissions; a platform permission is never valid on the tenant app.
 *
 * No platform permission reads tenant personal data. Staff reach it only through
 * an approved impersonation or break-glass session.
 */

export interface PlatformPermission {
  readonly key: string;
  readonly area: PlatformArea;
  readonly description: string;
  /** Plan phase in which the console screens and endpoints for it arrive. */
  readonly phase: number;
}

export const PLATFORM_AREAS = [
  'tenants',
  'plans',
  'billing',
  'staff',
  'flags',
  'impersonation',
  'breakglass',
  'audit',
  'support',
  'announcements',
  'analytics',
  'system',
  'sales',
  'data_requests',
] as const;
export type PlatformArea = (typeof PLATFORM_AREAS)[number];

const p = (
  key: string,
  area: PlatformArea,
  phase: number,
  description: string,
): PlatformPermission => ({ key, area, phase, description });

export const PLATFORM_PERMISSIONS: readonly PlatformPermission[] = [
  p(
    'platform.tenants.view',
    'tenants',
    2,
    'List and search tenants; view org type, plan, region, status and usage counts (no personal data)',
  ),
  p('platform.tenants.create', 'tenants', 2, 'Create tenants'),
  p('platform.tenants.create_demo', 'tenants', 2, 'Create demo tenants'),
  p('platform.tenants.suspend', 'tenants', 2, 'Suspend and reactivate tenants'),
  p('platform.tenants.trial', 'tenants', 3, 'Set or extend trials; grant complimentary access'),
  p('platform.tenants.discount', 'tenants', 3, 'Apply discounts to a tenant'),
  p('platform.tenants.delete', 'tenants', 4, 'Delete a tenant after a full export'),
  p('platform.plans.manage', 'plans', 3, 'Define plans, slabs, add-ons, trial length and coupons'),
  p(
    'platform.pricing.manage',
    'plans',
    3,
    'Change the USD price list, country overrides and rounding rules',
  ),
  p('platform.settings.manage', 'plans', 3, 'Change global settings'),
  p('platform.billing.view', 'billing', 3, 'View subscriptions, invoices and payments'),
  p(
    'platform.billing.manage',
    'billing',
    3,
    'Issue refunds and credit notes; work the failed-payment queue',
  ),
  p('platform.billing.reports', 'billing', 3, 'GST and tax reports'),
  p(
    'platform.staff.view',
    'staff',
    2,
    'View platform staff, their roles and access review details',
  ),
  p(
    'platform.staff.manage',
    'staff',
    2,
    'Invite and disable staff; assign roles they fully hold themselves',
  ),
  p('platform.roles.manage', 'staff', 2, 'Create and change platform roles'),
  p('platform.flags.view', 'flags', 2, 'View feature flags and their rules'),
  p('platform.flags.manage', 'flags', 2, 'Change feature flags in any environment'),
  p('platform.flags.manage_nonprod', 'flags', 2, 'Change feature flags outside production'),
  p(
    'platform.impersonation.request',
    'impersonation',
    2,
    'Request and use a time-boxed "log in as" a tenant user',
  ),
  p(
    'platform.impersonation.approve',
    'impersonation',
    2,
    'Approve, reject or end impersonation requests by others',
  ),
  p(
    'platform.breakglass.request',
    'breakglass',
    2,
    'Request time-boxed production data access for one tenant',
  ),
  p(
    'platform.breakglass.approve',
    'breakglass',
    2,
    'Approve, reject or revoke break-glass requests by others',
  ),
  p('platform.audit.view', 'audit', 2, 'Search and verify the platform audit log'),
  p('platform.tickets.work', 'support', 4, 'Work support tickets'),
  p('platform.tickets.assign', 'support', 4, 'Assign tickets and manage queues'),
  p('platform.sla.view', 'support', 4, 'View SLA reports'),
  p('platform.sla.manage', 'support', 4, 'Set SLA targets, support hours and holidays'),
  p('platform.kb.manage', 'support', 4, 'Write and publish knowledge-base articles'),
  p(
    'platform.status.manage',
    'system',
    4,
    'Post incidents and planned maintenance on the status page',
  ),
  p(
    'platform.announcements.manage',
    'announcements',
    4,
    'Send in-app banners and emails to tenants',
  ),
  p('platform.analytics.view', 'analytics', 3, 'MRR, ARR, churn, adoption and tenant health'),
  p('platform.system.view', 'system', 13, 'Service status, error rates, queues and storage'),
  p('platform.quotes.send', 'sales', 3, 'Send quotes; assisted onboarding'),
  p(
    'platform.data_requests.manage',
    'data_requests',
    4,
    'Tenant data exports, deletions and DPDP requests',
  ),
];

const byKey = new Map(PLATFORM_PERMISSIONS.map((x) => [x.key, x]));
export const getPlatformPermission = (key: string) => byKey.get(key);
export function requirePlatformPermission(key: string): PlatformPermission {
  const def = byKey.get(key);
  if (!def) throw new Error(`Unknown platform permission "${key}"`);
  return def;
}

export interface PlatformRoleTemplate {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly permissions: readonly string[];
  /** Cannot be edited, disabled or deleted. */
  readonly system?: boolean;
}

const ALL = PLATFORM_PERMISSIONS.map((x) => x.key);

/** The eight roles from the requirements draft. */
export const PLATFORM_ROLE_TEMPLATES: readonly PlatformRoleTemplate[] = [
  {
    key: 'super_admin',
    name: 'Super Admin',
    description:
      'Everything, including pricing, platform staff and roles. Every action is still audited.',
    permissions: ALL,
    system: true,
  },
  {
    key: 'platform_admin',
    name: 'Platform Admin',
    description:
      'Manage tenants, view billing, manage support staff. Cannot change pricing or platform roles.',
    permissions: [
      'platform.tenants.view',
      'platform.tenants.create',
      'platform.tenants.create_demo',
      'platform.tenants.suspend',
      'platform.tenants.trial',
      'platform.tenants.discount',
      'platform.billing.view',
      'platform.staff.view',
      'platform.staff.manage',
      'platform.flags.view',
      'platform.audit.view',
      'platform.data_requests.manage',
    ],
  },
  {
    key: 'billing_finance',
    name: 'Billing / Finance',
    description:
      'Invoices, refunds, credit notes, GST reports, failed-payment follow-up. No tenant academic data.',
    permissions: [
      'platform.tenants.view',
      'platform.billing.view',
      'platform.billing.manage',
      'platform.billing.reports',
    ],
  },
  {
    key: 'support_lead',
    name: 'Support Lead',
    description:
      'Assign tickets, approve impersonation requests, view SLA reports. Cannot edit billing or plans.',
    permissions: [
      'platform.tenants.view',
      'platform.staff.view',
      'platform.impersonation.request',
      'platform.impersonation.approve',
      'platform.tickets.work',
      'platform.tickets.assign',
      'platform.sla.view',
      'platform.sla.manage',
      'platform.kb.manage',
      'platform.announcements.manage',
      'platform.status.manage',
    ],
  },
  {
    key: 'support_agent',
    name: 'Support Agent',
    description:
      'Work tickets, view tenant configuration, impersonate a tenant user with approval. Cannot export or delete.',
    permissions: [
      'platform.tenants.view',
      'platform.impersonation.request',
      'platform.tickets.work',
    ],
  },
  {
    key: 'developer',
    name: 'Developer',
    description:
      'Logs and metrics, feature flags outside production. Production tenant data only through break-glass.',
    permissions: [
      'platform.flags.view',
      'platform.flags.manage_nonprod',
      'platform.system.view',
      'platform.breakglass.request',
    ],
  },
  {
    key: 'sre',
    name: 'DevOps / SRE',
    description:
      'Infrastructure, backups, incident response, break-glass access and approval. Cannot change billing or plans.',
    permissions: [
      'platform.flags.view',
      'platform.system.view',
      'platform.breakglass.request',
      'platform.breakglass.approve',
      'platform.status.manage',
    ],
  },
  {
    key: 'sales_onboarding',
    name: 'Sales / Onboarding',
    description: 'Create demo tenants, send quotes, assisted onboarding. No live tenant data.',
    permissions: ['platform.tenants.view', 'platform.tenants.create_demo', 'platform.quotes.send'],
  },
];

export const getPlatformTemplate = (key: string) =>
  PLATFORM_ROLE_TEMPLATES.find((t) => t.key === key);

/**
 * Privileged platform permissions: powers over staff, money, production
 * configuration, approvals and deletion. Mirrors the tenant 'sensitive' set.
 */
export const PRIVILEGED_PLATFORM_PERMISSIONS: ReadonlySet<string> = new Set([
  'platform.staff.manage',
  'platform.roles.manage',
  'platform.plans.manage',
  'platform.pricing.manage',
  'platform.settings.manage',
  'platform.billing.manage',
  'platform.flags.manage',
  'platform.impersonation.approve',
  'platform.breakglass.approve',
  'platform.tenants.delete',
  'platform.tenants.discount',
  'platform.data_requests.manage',
]);

/**
 * The escalation rule (ADR 0004): to give or take away a role you must hold every
 * privileged permission in it. A Platform Admin can appoint Support Agents but not
 * Support Leads (approval power), Finance (refunds) or Super Admins.
 */
export function missingForAssignment(
  held: ReadonlySet<string>,
  rolePermissions: readonly string[],
): string[] {
  return rolePermissions.filter((k) => PRIVILEGED_PLATFORM_PERMISSIONS.has(k) && !held.has(k));
}

export function validatePlatformCatalogue(): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const x of PLATFORM_PERMISSIONS) {
    if (seen.has(x.key)) problems.push(`duplicate ${x.key}`);
    seen.add(x.key);
    if (!x.key.startsWith('platform.')) problems.push(`${x.key} must start with platform.`);
  }
  for (const k of PRIVILEGED_PLATFORM_PERMISSIONS)
    if (!byKey.has(k)) problems.push(`privileged set names unknown ${k}`);
  for (const t of PLATFORM_ROLE_TEMPLATES) {
    for (const k of t.permissions) if (!byKey.has(k)) problems.push(`${t.key} uses unknown ${k}`);
  }
  return problems;
}
