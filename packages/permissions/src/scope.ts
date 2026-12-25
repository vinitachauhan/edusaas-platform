import { getPermission, type ScopeType } from './catalogue';

/** Where a role assignment or delegated grant applies. */
export type Scope =
  | { type: 'tenant' }
  | { type: 'branch_set'; branchIds: readonly string[] }
  | { type: 'branch'; branchId: string }
  | { type: 'department'; departmentId: string }
  | { type: 'group'; groupId: string }
  | { type: 'subject_in_group'; groupId: string; subjectId: string }
  | { type: 'self' }
  | { type: 'linked_children' };

export type GrantSource =
  | { kind: 'role'; roleId: string; assignmentId: string }
  | { kind: 'delegation'; delegationId: string };

export interface Grant {
  permission: string;
  scope: Scope;
  source: GrantSource;
}

/** The person acting, with the facts that self and linked_children scopes need. */
export interface Subject {
  userId: string;
  /** Student records that are this user (a student signed in). */
  studentIds: readonly string[];
  /** Groups those student records are enrolled in, plus all their ancestors. */
  enrolledGroupIds: readonly string[];
  /** Students linked to this user as guardian. */
  childStudentIds: readonly string[];
  /** Groups those children are enrolled in, plus all their ancestors. */
  childGroupIds: readonly string[];
}

/**
 * Where the resource being acted on sits. Callers fill in what they know, as
 * loaded inside the tenant's RLS transaction:
 *   groupIds      – the resource's own group FIRST, then its ancestors (section, class)
 *   departmentIds – departments the resource belongs to (via subject or group)
 *   studentId     – the student the resource is about, if any
 *   userId        – the member the resource belongs to, if any (own payslip, own task)
 * An empty target means "the tenant as a whole" and only tenant scope covers it.
 */
export interface Target {
  branchId?: string | null;
  departmentIds?: readonly string[];
  groupIds?: readonly string[];
  subjectId?: string | null;
  studentId?: string | null;
  userId?: string | null;
}

/**
 * For self and linked_children: the resource's own group must be one the person
 * (or child) belongs to, directly or as an ancestor. A notice to Class 6 reaches a
 * 6A student; a notice to 6B does not, even though 6B shares the ancestor Class 6.
 */
const ownGroupIn = (groupIds: readonly string[] | undefined, memberOf: readonly string[]) =>
  !!groupIds?.[0] && memberOf.includes(groupIds[0]);

/** Does a grant's scope cover the target? */
export function covers(scope: Scope, target: Target, subject: Subject): boolean {
  switch (scope.type) {
    case 'tenant':
      return true;
    case 'branch_set':
      return !!target.branchId && scope.branchIds.includes(target.branchId);
    case 'branch':
      return !!target.branchId && target.branchId === scope.branchId;
    case 'department':
      return !!target.departmentIds?.includes(scope.departmentId);
    case 'group':
      return !!target.groupIds?.includes(scope.groupId);
    case 'subject_in_group':
      return (
        !!target.groupIds?.includes(scope.groupId) &&
        !!target.subjectId &&
        target.subjectId === scope.subjectId
      );
    case 'self':
      if (target.userId) return target.userId === subject.userId;
      if (target.studentId) return subject.studentIds.includes(target.studentId);
      return ownGroupIn(target.groupIds, subject.enrolledGroupIds);
    case 'linked_children':
      if (target.studentId) return subject.childStudentIds.includes(target.studentId);
      if (target.userId) return false;
      return ownGroupIn(target.groupIds, subject.childGroupIds);
  }
}

/** Is `permission` granted for this target by any grant? */
export function can(
  grants: readonly Grant[],
  permission: string,
  target: Target,
  subject: Subject,
): boolean {
  return grants.some((g) => g.permission === permission && covers(g.scope, target, subject));
}

/** Does the subject hold `permission` anywhere? Used before loading a resource. */
export function holdsAnywhere(grants: readonly Grant[], permission: string): boolean {
  return grants.some((g) => g.permission === permission);
}

export interface AssignmentInput {
  assignmentId: string;
  roleId: string;
  permissions: readonly string[];
  scope: Scope;
}

export interface DelegationInput {
  delegationId: string;
  permission: string;
  groupId: string;
}

/**
 * Effective grants = the union of every role assignment's permissions, each
 * limited to its own scope, plus active delegated grants. A permission only
 * applies at scope types it declares; unknown permissions are dropped.
 */
export function effectiveGrants(
  assignments: readonly AssignmentInput[],
  delegations: readonly DelegationInput[] = [],
): Grant[] {
  const grants: Grant[] = [];
  for (const a of assignments) {
    for (const key of a.permissions) {
      const def = getPermission(key);
      if (def && def.scopes.includes(a.scope.type)) {
        grants.push({
          permission: key,
          scope: a.scope,
          source: { kind: 'role', roleId: a.roleId, assignmentId: a.assignmentId },
        });
      }
    }
  }
  for (const d of delegations) {
    const def = getPermission(d.permission);
    if (def?.delegable) {
      grants.push({
        permission: d.permission,
        scope: { type: 'group', groupId: d.groupId },
        source: { kind: 'delegation', delegationId: d.delegationId },
      });
    }
  }
  return grants;
}

/** Validates a scope value against its declared type (for API input and DB rows). */
export function isScopeType(value: string): value is ScopeType {
  return [
    'tenant',
    'branch_set',
    'branch',
    'department',
    'group',
    'subject_in_group',
    'self',
    'linked_children',
  ].includes(value);
}
