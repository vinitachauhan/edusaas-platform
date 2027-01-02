/**
 * Permission catalogue (IMPLEMENTATION_PLAN §4.3). Permissions live in code as
 * `module.resource.action`. Each one declares:
 *   module  – the entitlement module that must be in the tenant's plan (Phase 3)
 *   action  – read | write | export, checked against the subscription state
 *   scopes  – the scope types it can be granted at
 * Roles are per-tenant bundles of these keys. Endpoints for most modules arrive
 * in later phases; their permissions are defined now so role templates are complete.
 */
export const SCOPE_TYPES = [
  'tenant',
  'branch_set',
  'branch',
  'department',
  'group',
  'subject_in_group',
  'self',
  'linked_children',
] as const;
export type ScopeType = (typeof SCOPE_TYPES)[number];

export const MODULES = [
  'core',
  'people',
  'admissions',
  'timetable',
  'attendance',
  'assessment',
  'online_tests',
  'results',
  'fees',
  'finance',
  'communication',
  'lms',
  'operations',
  'reports',
  'hr',
  'payroll',
  'transport',
  'hostel',
  'library',
  'inventory',
  'live_classes',
  'canteen',
] as const;
export type ModuleKey = (typeof MODULES)[number];

export type PermissionAction = 'read' | 'write' | 'export';

export interface PermissionDef {
  readonly key: string;
  readonly module: ModuleKey;
  readonly action: PermissionAction;
  readonly scopes: readonly ScopeType[];
  readonly description: string;
  /** Can a Class Teacher delegate this to a Class Representative of their section? */
  readonly delegable?: boolean;
  /**
   * Money, roles, settings, publishing or bulk data. Only someone who holds it
   * may give it to others (escalation rule, ADR 0003).
   */
  readonly sensitive?: boolean;
}

export const PERMISSION_KEY_PATTERN = /^[a-z][a-z_]*(\.[a-z][a-z_]*){1,2}$/;

// Scope shorthands keep the table readable.
const T = 'tenant';
const BS = 'branch_set';
const B = 'branch';
const D = 'department';
const G = 'group';
const SG = 'subject_in_group';
const SELF = 'self';
const KIDS = 'linked_children';
const ACADEMIC_READ = [T, BS, B, D, G, SG, SELF, KIDS] as const;

function p(
  key: string,
  module: ModuleKey,
  action: PermissionAction,
  scopes: readonly ScopeType[],
  description: string,
  delegable?: boolean,
): PermissionDef {
  return delegable
    ? { key, module, action, scopes, description, delegable }
    : { key, module, action, scopes, description };
}

const RAW_PERMISSIONS: readonly PermissionDef[] = [
  // Core: tenant administration (always on)
  p('tenant.settings.manage', 'core', 'write', [T], 'Change organisation settings'),
  p(
    'tenant.billing.manage',
    'core',
    'write',
    [T],
    'Manage the subscription, plan and invoices with us',
  ),
  p('branches.view', 'core', 'read', [T, BS, B], 'View branches and campuses'),
  p('branches.manage', 'core', 'write', [T], 'Create and edit branches and campuses'),
  p('roles.view', 'core', 'read', [T], 'View roles and their permissions'),
  p(
    'roles.manage',
    'core',
    'write',
    [T],
    'Create, rename, disable roles and change their permissions',
  ),
  p('members.view', 'core', 'read', [T, BS, B, D, G], 'View members and their roles'),
  p('members.manage', 'core', 'write', [T, BS, B], 'Invite members and assign or remove roles'),
  p(
    'delegations.manage',
    'core',
    'write',
    [T, B, G],
    'Grant or remove extra permissions for Class Representatives (owners and branch heads can oversee and revoke)',
  ),
  p('audit.view', 'core', 'read', [T, BS, B], 'View the audit log'),
  p('data.export', 'core', 'export', [T], 'Export all organisation data'),
  // Contacting our support and data-protection requests (ADR 0006): the `account` action
  // class, so they keep working while the subscription is read-only or suspended.
  p(
    'support.contact',
    'core',
    'write',
    [T, BS, B, D],
    'Contact EduSaaS support and see your tickets',
  ),
  p(
    'privacy.requests.manage',
    'core',
    'write',
    [T],
    'Handle data-protection requests (access, correction, erasure, grievance)',
  ),
  p(
    'org.structure.view',
    'core',
    'read',
    [T, BS, B, D, G, SG, SELF, KIDS],
    'View academic years, classes, sections, batches, periods',
  ),
  p(
    'org.structure.manage',
    'core',
    'write',
    [T, BS, B],
    'Manage academic years, classes, sections, batches, periods',
  ),
  p('org.import', 'core', 'write', [T, B], 'Bulk import students, staff and parents'),

  // People
  p('students.view', 'people', 'read', ACADEMIC_READ, 'View student profiles'),
  p(
    'students.manage',
    'people',
    'write',
    [T, BS, B, G],
    'Create and edit student profiles, promotions',
  ),
  p('students.remarks.write', 'people', 'write', [G], 'Write class remarks on students'),
  p('staff.view', 'people', 'read', [T, BS, B, D], 'View staff profiles'),
  p('staff.manage', 'people', 'write', [T, BS, B], 'Create and edit staff profiles'),
  p('guardians.manage', 'people', 'write', [T, B, G], 'Link and edit parents and guardians'),
  p(
    'documents.issue',
    'people',
    'write',
    [T, B],
    'Issue ID cards, transfer and bonafide certificates',
  ),
  p(
    'consent.manage',
    'people',
    'write',
    [T, B],
    'Set consent purposes and record consent given on paper',
  ),
  p(
    'consent.give',
    'people',
    'write',
    [SELF, KIDS],
    'Give or withdraw consent for yourself or your children',
  ),

  // Admissions and front desk
  p('admissions.view', 'admissions', 'read', [T, BS, B], 'View enquiries and admissions'),
  p('admissions.manage', 'admissions', 'write', [T, B], 'Manage enquiries and admissions'),

  // Timetable
  p('timetable.view', 'timetable', 'read', ACADEMIC_READ, 'View timetables'),
  p('timetable.manage', 'timetable', 'write', [T, B], 'Build and change timetables'),
  p('substitutions.manage', 'timetable', 'write', [T, B, D], 'Arrange substitute teachers'),

  // Attendance
  p('attendance.view', 'attendance', 'read', ACADEMIC_READ, 'View attendance'),
  p(
    'attendance.mark',
    'attendance',
    'write',
    [T, B, G, SG],
    'Mark daily or period attendance',
    true,
  ),
  p(
    'attendance.edit_after_lock',
    'attendance',
    'write',
    [T, B, G],
    'Approve attendance changes after the lock time',
  ),
  p('recordings.upload', 'attendance', 'write', [G, SG], 'Attach a class recording to a period'),

  // Assessment
  p(
    'assessments.view',
    'assessment',
    'read',
    ACADEMIC_READ,
    'View exams, schedules and assessments',
  ),
  p(
    'assessments.manage',
    'assessment',
    'write',
    [T, B, D],
    'Set up exam terms, schedules, components and weights',
  ),
  p('marks.enter', 'assessment', 'write', [B, D, G, SG], 'Enter marks'),
  p('marks.moderate', 'assessment', 'write', [B, D], 'Moderate marks'),
  p('marks.approve', 'assessment', 'write', [T, B], 'Approve marks'),
  p('marks.edit_after_lock', 'assessment', 'write', [T, B, D], 'Change marks after the lock date'),
  p('marks.publish', 'results', 'write', [T, B], 'Publish results to students and parents'),
  p('grading.manage', 'assessment', 'write', [T], 'Configure grading schemes'),
  p(
    'online_tests.manage',
    'online_tests',
    'write',
    [T, B, D, SG],
    'Create online tests and question banks',
  ),
  p('online_tests.take', 'online_tests', 'write', [SELF], 'Take online tests'),

  // Results
  p(
    'results.view',
    'results',
    'read',
    [T, BS, B, D, G, SELF, KIDS],
    'View results and report cards',
  ),
  p('results.compute', 'results', 'write', [T, B], 'Compute results and generate report cards'),
  p('report_cards.sign_class', 'results', 'write', [G], 'Class Teacher sign-off on report cards'),
  p(
    'report_cards.sign_principal',
    'results',
    'write',
    [T, B],
    'Principal sign-off on report cards',
  ),
  p('analytics.view', 'results', 'read', [T, BS, B, D, G], 'View progress analytics'),

  // Fees
  p('fees.view', 'fees', 'read', [T, BS, B, G, SELF, KIDS], 'View fees and dues'),
  p(
    'fees.structure.manage',
    'fees',
    'write',
    [T, B],
    'Manage fee structures, instalments, fines, concessions',
  ),
  p('fees.collect', 'fees', 'write', [T, B], 'Record fee payments and issue receipts'),
  p('fees.concession.approve', 'fees', 'write', [T, B], 'Approve concessions and scholarships'),
  p('fees.refund', 'fees', 'write', [T, B], 'Refund fee payments'),
  p('fees.pay', 'fees', 'write', [SELF, KIDS], 'Pay fees online'),
  p('fees.reports.view', 'fees', 'read', [T, BS, B], 'View collection, dues and defaulter reports'),

  // Finance
  p('ledger.view', 'finance', 'read', [T, BS, B], 'View the ledger and platform balance'),
  p('expenses.manage', 'finance', 'write', [T, B], 'Record expenses'),
  p('payouts.create', 'finance', 'write', [T, B], 'Create payouts (salaries, vendors, refunds)'),
  p('payouts.approve', 'finance', 'write', [T], 'Approve payouts'),
  p('finance.export', 'finance', 'export', [T, B], 'Export finance data (Tally, Excel, CSV)'),

  // Communication
  p(
    'notices.view',
    'communication',
    'read',
    [T, BS, B, G, SELF, KIDS],
    'Read notices and circulars',
  ),
  p('notices.post', 'communication', 'write', [T, BS, B, D, G], 'Post notices and circulars', true),
  p(
    'messages.send',
    'communication',
    'write',
    [T, B, G, SG, SELF, KIDS],
    'Send messages between teachers and parents',
  ),
  p('messages.moderate', 'communication', 'write', [T, B], 'Moderate chats'),
  p(
    'messaging.credits.manage',
    'communication',
    'write',
    [T],
    'Buy and allocate SMS and WhatsApp credits',
  ),
  p('events.manage', 'communication', 'write', [T, B, G], 'Manage the event calendar and PTMs'),

  // Learning
  p(
    'lms.view',
    'lms',
    'read',
    [T, B, D, G, SG, SELF, KIDS],
    'View homework, assignments and study material',
  ),
  p('assignments.manage', 'lms', 'write', [D, G, SG], 'Set and grade homework and assignments'),
  p('assignments.submit', 'lms', 'write', [SELF], 'Submit homework and assignments'),
  p(
    'materials.manage',
    'lms',
    'write',
    [B, D, SG],
    'Manage study material and the recordings library',
  ),

  // Operations
  p('service_tasks.view', 'operations', 'read', [T, B, SELF], 'View facility tasks'),
  p('service_tasks.manage', 'operations', 'write', [T, B], 'Raise and assign facility tasks'),
  p('service_tasks.work', 'operations', 'write', [SELF], 'Update and complete assigned tasks'),
  p('visitors.manage', 'operations', 'write', [T, B], 'Keep the visitor log'),

  // Reports
  p('reports.view', 'reports', 'read', [T, BS, B, D, G], 'View dashboards and standard reports'),
  p('reports.schedule', 'reports', 'write', [T, BS, B], 'Schedule emailed reports'),

  // HR
  p('hr.staff_attendance.view', 'hr', 'read', [T, BS, B, D, SELF], 'View staff attendance'),
  p('hr.staff_attendance.mark', 'hr', 'write', [T, B, SELF], 'Check in, or enter staff attendance'),
  p('hr.leave.request', 'hr', 'write', [SELF], 'Request leave'),
  p('hr.leave.approve', 'hr', 'write', [T, B, D], 'Approve leave'),
  p(
    'hr.manage',
    'hr',
    'write',
    [T, B],
    'Manage shifts, leave types, staff documents and appraisals',
  ),

  // Payroll
  p('payroll.view', 'payroll', 'read', [T, B, SELF], 'View payroll and payslips'),
  p('payroll.manage', 'payroll', 'write', [T, B], 'Manage salary structures'),
  p('payroll.run', 'payroll', 'write', [T, B], 'Run monthly payroll'),

  // Transport, hostel, library, inventory
  p('transport.view', 'transport', 'read', [T, B, SELF, KIDS], 'View routes and live bus location'),
  p(
    'transport.manage',
    'transport',
    'write',
    [T, B],
    'Manage routes, stops, vehicles and assignments',
  ),
  p('transport.track', 'transport', 'write', [SELF], 'Share live location as a driver'),
  p('hostel.view', 'hostel', 'read', [T, B, SELF, KIDS], 'View hostel allocation'),
  p('hostel.manage', 'hostel', 'write', [T, B], 'Manage hostel rooms, beds and allocation'),
  p('library.view', 'library', 'read', [T, B, SELF, KIDS], 'View the library catalogue and loans'),
  p('library.manage', 'library', 'write', [T, B], 'Issue and return books, manage fines'),
  p('inventory.manage', 'inventory', 'write', [T, B], 'Manage stock and purchases'),
  // Phase 14 (ADR 0016): the canteen
  p(
    'canteen.view',
    'canteen',
    'read',
    [T, B, SELF, KIDS],
    'View canteen menus, wallets and purchases',
  ),
  p('canteen.order', 'canteen', 'write', [SELF, KIDS], 'Pre-order canteen meals'),
  p('canteen.pay', 'canteen', 'write', [SELF, KIDS], 'Top up a canteen wallet online'),
  p(
    'canteen.sell',
    'canteen',
    'write',
    [T, B],
    'Sell at the canteen counter and hand out pre-orders',
  ),
  p(
    'canteen.manage',
    'canteen',
    'write',
    [T, B],
    'Manage canteen items, menus, settings and wallet controls',
  ),
  p('canteen.collect', 'canteen', 'write', [T, B], 'Take canteen wallet top-ups at the office'),
  p('canteen.refund', 'canteen', 'write', [T, B], 'Refund canteen wallet balances'),
  p('canteen.reports', 'canteen', 'read', [T, B], 'View canteen sales and wallet reports'),
  // Phase 12 (ADR 0014): attendance terminals and GPS trackers, and their keys
  p(
    'devices.manage',
    'core',
    'write',
    [T, B],
    'Register attendance and GPS devices, issue and revoke their keys',
  ),
  // Phase 13 (ADR 0015): Enterprise API keys
  p('api_keys.manage', 'core', 'write', [T], 'Create, rotate and revoke API keys for integrations'),

  // Live classes
  p('live_classes.host', 'live_classes', 'write', [D, G, SG], 'Host live classes'),
  p('live_classes.join', 'live_classes', 'read', [G, SELF], 'Join live classes'),
  p(
    'live_classes.manage',
    'live_classes',
    'write',
    [T, B],
    'Manage live class settings; see recording storage and class quality',
  ),
  p(
    'recordings.view',
    'live_classes',
    'read',
    [T, B, D, G, SG, SELF, KIDS],
    'Watch class recordings',
  ),
];

const SENSITIVE = new Set([
  'tenant.settings.manage',
  'tenant.billing.manage',
  'branches.manage',
  'roles.manage',
  'members.manage',
  'audit.view',
  'data.export',
  'privacy.requests.manage',
  'org.import',
  'grading.manage',
  'marks.publish',
  'marks.approve',
  'marks.edit_after_lock',
  'results.compute',
  'fees.structure.manage',
  'fees.collect',
  'fees.concession.approve',
  'fees.refund',
  'ledger.view',
  'expenses.manage',
  'payouts.create',
  'payouts.approve',
  'finance.export',
  'messaging.credits.manage',
  'payroll.manage',
  'payroll.run',
  'payroll.view',
  'hr.manage',
  'devices.manage',
  'api_keys.manage',
  'canteen.manage',
  'canteen.collect',
  'canteen.refund',
]);

/**
 * Permissions an API key never holds, whatever its role (ADR 0015 section 1): who may
 * do what, keys and devices, the organisation's settings and billing, privacy
 * requests, and the second, human step of maker-checker actions.
 */
export const API_KEY_EXCLUDED: ReadonlySet<string> = new Set([
  'roles.manage',
  'members.manage',
  'api_keys.manage',
  'devices.manage',
  'tenant.settings.manage',
  'tenant.billing.manage',
  'branches.manage',
  'privacy.requests.manage',
  'payouts.approve',
  'marks.approve',
  'fees.concession.approve',
  'fees.refund',
  'payroll.run',
  'canteen.refund',
]);

export const PERMISSIONS: readonly PermissionDef[] = RAW_PERMISSIONS.map((d) =>
  SENSITIVE.has(d.key) ? { ...d, sensitive: true } : d,
);

export type PermissionKey = string;

const BY_KEY = new Map(PERMISSIONS.map((d) => [d.key, d]));

export function getPermission(key: string): PermissionDef | undefined {
  return BY_KEY.get(key);
}

export function requirePermission(key: string): PermissionDef {
  const def = BY_KEY.get(key);
  if (!def) throw new Error(`Unknown permission: ${key}`);
  return def;
}

export function validateCatalogue(defs: readonly PermissionDef[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const d of defs) {
    if (!PERMISSION_KEY_PATTERN.test(d.key))
      errors.push(`${d.key}: key must be module.resource.action`);
    if (seen.has(d.key)) errors.push(`${d.key}: duplicate key`);
    seen.add(d.key);
    if (d.scopes.length === 0) errors.push(`${d.key}: needs at least one scope type`);
    if (new Set(d.scopes).size !== d.scopes.length) errors.push(`${d.key}: duplicate scope type`);
    if (d.delegable && !d.scopes.includes('group'))
      errors.push(`${d.key}: delegable permissions must support group scope`);
  }
  return errors;
}
