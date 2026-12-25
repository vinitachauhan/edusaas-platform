import { sql } from 'kysely';
import type { Scope, Target } from '@edusaas/permissions';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/**
 * Builds authorisation targets from rows, inside the tenant's RLS transaction,
 * so a resource of another tenant is simply not found (404, never 403).
 */
export async function groupTarget(
  trx: TenantTrx,
  groupId: string,
): Promise<(Target & { groupIds: string[] }) | null> {
  const { rows } = await sql<{ id: string; branch_id: string; department_id: string | null }>`
    with recursive chain as (
      select id, parent_id, branch_id, department_id, 0 as depth from app.academic_group where id = ${groupId}
      union all
      select g.id, g.parent_id, g.branch_id, g.department_id, c.depth + 1
      from app.academic_group g join chain c on g.id = c.parent_id
      where c.depth < 20
    )
    select id, branch_id, department_id from chain order by depth`.execute(trx);
  if (rows.length === 0) return null;
  return {
    branchId: rows[0]!.branch_id,
    groupIds: rows.map((r) => r.id),
    departmentIds: [...new Set(rows.map((r) => r.department_id).filter((d): d is string => !!d))],
  };
}

export async function studentTarget(trx: TenantTrx, studentId: string): Promise<Target | null> {
  const s = await trx
    .selectFrom('app.student')
    .select(['id', 'group_id'])
    .where('id', '=', studentId)
    .executeTakeFirst();
  if (!s) return null;
  const g = await groupTarget(trx, s.group_id);
  return g ? { ...g, studentId: s.id } : null;
}

/**
 * Where a role assignment's scope sits, for "may this person assign it?" checks.
 * Returns one target per location (several for a branch set), [] for the whole
 * tenant, or null if a referenced row does not exist in this tenant.
 * self / linked_children return 'personal' (they only reach the member's own data).
 */
export async function scopeTargets(
  trx: TenantTrx,
  scope: Scope,
): Promise<Target[] | 'personal' | null> {
  switch (scope.type) {
    case 'tenant':
      return [{}];
    case 'self':
    case 'linked_children':
      return 'personal';
    case 'branch': {
      const b = await trx
        .selectFrom('app.branch')
        .select('id')
        .where('id', '=', scope.branchId)
        .executeTakeFirst();
      return b ? [{ branchId: b.id }] : null;
    }
    case 'branch_set': {
      const bs = await trx
        .selectFrom('app.branch')
        .select('id')
        .where('id', 'in', [...scope.branchIds])
        .execute();
      return bs.length === new Set(scope.branchIds).size
        ? bs.map((b) => ({ branchId: b.id }))
        : null;
    }
    case 'department': {
      const d = await trx
        .selectFrom('app.department')
        .select(['id', 'branch_id'])
        .where('id', '=', scope.departmentId)
        .executeTakeFirst();
      return d ? [{ branchId: d.branch_id, departmentIds: [d.id] }] : null;
    }
    case 'group': {
      const g = await groupTarget(trx, scope.groupId);
      return g ? [g] : null;
    }
    case 'subject_in_group': {
      const g = await groupTarget(trx, scope.groupId);
      const s = await trx
        .selectFrom('app.subject')
        .select(['id', 'department_id'])
        .where('id', '=', scope.subjectId)
        .executeTakeFirst();
      if (!g || !s) return null;
      return [
        {
          ...g,
          subjectId: s.id,
          departmentIds: [
            ...(g.departmentIds ?? []),
            ...(s.department_id ? [s.department_id] : []),
          ],
        },
      ];
    }
  }
}

/** Converts a role_assignment row into a Scope. */
export function scopeFromRow(r: {
  scope_type: string;
  branch_id: string | null;
  branch_ids: string[] | null;
  department_id: string | null;
  group_id: string | null;
  subject_id: string | null;
}): Scope {
  switch (r.scope_type) {
    case 'branch_set':
      return { type: 'branch_set', branchIds: r.branch_ids ?? [] };
    case 'branch':
      return { type: 'branch', branchId: r.branch_id! };
    case 'department':
      return { type: 'department', departmentId: r.department_id! };
    case 'group':
      return { type: 'group', groupId: r.group_id! };
    case 'subject_in_group':
      return { type: 'subject_in_group', groupId: r.group_id!, subjectId: r.subject_id! };
    case 'self':
      return { type: 'self' };
    case 'linked_children':
      return { type: 'linked_children' };
    default:
      return { type: 'tenant' };
  }
}

/** Columns for inserting a Scope into role_assignment. */
export function scopeColumns(scope: Scope) {
  return {
    scope_type: scope.type,
    branch_id: scope.type === 'branch' ? scope.branchId : null,
    branch_ids: scope.type === 'branch_set' ? [...scope.branchIds] : null,
    department_id: scope.type === 'department' ? scope.departmentId : null,
    group_id: scope.type === 'group' || scope.type === 'subject_in_group' ? scope.groupId : null,
    subject_id: scope.type === 'subject_in_group' ? scope.subjectId : null,
  };
}
