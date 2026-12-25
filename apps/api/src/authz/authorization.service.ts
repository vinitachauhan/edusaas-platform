import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { checkEntitlement, type PlanFeature, type SubscriptionState } from '@edusaas/entitlements';
import {
  can,
  effectiveGrants,
  getPermission,
  holdsAnywhere,
  requirePermission,
  type Grant,
  type Scope,
  type Subject,
  type Target,
} from '@edusaas/permissions';
import { AppError, forbidden } from '../common/errors';
import {
  requireMember,
  requireTenant,
  type MemberInfo,
  type RequestContext,
  type SessionInfo,
  type TenantInfo,
} from '../common/request-context';
import { TenantPools } from '../tenancy/tenant-pools.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import { scopeFromRow, scopeTargets } from './scope-resolver';

/**
 * Flow 3: entitlement → permission → scope (IMPLEMENTATION_PLAN §4.3).
 * The pipeline guard runs the first two before the handler; handlers call
 * authorize() once they have loaded the resource and know its target.
 */
@Injectable()
export class AuthorizationService {
  constructor(@Inject(TenantPools) private readonly pools: TenantPools) {}

  /** Loads the member's grants and subject facts; null if not an active member. */
  async loadMember(tenant: TenantInfo, session: SessionInfo): Promise<MemberInfo | null> {
    return this.pools.withTenant(
      { tenantId: tenant.tenantId, userId: session.userId, actorType: 'user' },
      async (trx) => {
        const m = await trx
          .selectFrom('app.membership')
          .select('id')
          .where('user_id', '=', session.userId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (!m) return null;

        const assignments = await trx
          .selectFrom('app.role_assignment as ra')
          .innerJoin('app.role as r', 'r.id', 'ra.role_id')
          .leftJoin('app.role_permission as rp', 'rp.role_id', 'r.id')
          .select([
            'ra.id',
            'ra.role_id',
            'ra.scope_type',
            'ra.branch_id',
            'ra.branch_ids',
            'ra.department_id',
            'ra.group_id',
            'ra.subject_id',
            'r.requires_mfa',
            sql<
              string[]
            >`coalesce(array_agg(rp.permission_key) filter (where rp.permission_key is not null), '{}')`.as(
              'permissions',
            ),
          ])
          .where('ra.membership_id', '=', m.id)
          .where('r.enabled', '=', true)
          .groupBy(['ra.id', 'r.requires_mfa'])
          .execute();

        const delegations = await trx
          .selectFrom('app.delegated_grant')
          .select(['id', 'permission_key', 'group_id'])
          .where('grantee_membership_id', '=', m.id)
          .where('revoked_at', 'is', null)
          .execute();

        const subject = await this.loadSubject(trx, session.userId, m.id);
        const grants = effectiveGrants(
          assignments.map((a) => ({
            assignmentId: a.id,
            roleId: a.role_id,
            permissions: a.permissions,
            scope: scopeFromRow(a),
          })),
          delegations.map((d) => ({
            delegationId: d.id,
            permission: d.permission_key,
            groupId: d.group_id,
          })),
        );
        return {
          membershipId: m.id,
          grants,
          subject,
          requiresMfa: assignments.some((a) => a.requires_mfa),
        };
      },
    );
  }

  private async loadSubject(
    trx: TenantTrx,
    userId: string,
    membershipId: string,
  ): Promise<Subject> {
    const own = await trx
      .selectFrom('app.student')
      .select(['id', 'group_id'])
      .where('membership_id', '=', membershipId)
      .execute();
    const kids = await trx
      .selectFrom('app.guardian_link as gl')
      .innerJoin('app.student as s', 's.id', 'gl.student_id')
      .select(['s.id', 's.group_id'])
      .where('gl.guardian_membership_id', '=', membershipId)
      .execute();
    const withAncestors = async (groupIds: string[]) => {
      if (groupIds.length === 0) return [];
      const { rows } = await sql<{ id: string }>`
        with recursive up as (
          select id, parent_id, 0 as depth from app.academic_group where id in (${sql.join(groupIds)})
          union all
          select g.id, g.parent_id, up.depth + 1 from app.academic_group g join up on g.id = up.parent_id where up.depth < 20
        ) select distinct id from up`.execute(trx);
      return rows.map((r) => r.id);
    };
    return {
      userId,
      studentIds: own.map((s) => s.id),
      enrolledGroupIds: await withAncestors(own.map((s) => s.group_id)),
      childStudentIds: kids.map((k) => k.id),
      childGroupIds: await withAncestors(kids.map((k) => k.group_id)),
    };
  }

  /** Entitlement check (plan modules + subscription state). */
  checkEntitlement(tenant: TenantInfo, permissionKey: string): void {
    const def = requirePermission(permissionKey);
    const r = checkEntitlement({
      state: tenant.subscriptionState as SubscriptionState,
      enabledModules: tenant.enabledModules ?? 'all',
      permissionKey,
      module: def.module,
      action: def.action,
    });
    if (!r.allowed) {
      throw new AppError(
        403,
        r.reason === 'module_not_in_plan' ? 'module_not_in_plan' : 'subscription_restricted',
        r.reason === 'module_not_in_plan'
          ? 'This feature is not in your plan'
          : 'Your subscription does not allow this right now',
      );
    }
  }

  /** Plan features finer than a module (ADR 0005): `features` null means no plan limits yet. */
  hasFeature(ctx: RequestContext, feature: PlanFeature): boolean {
    const f = requireTenant(ctx).features;
    return f === null || f.includes(feature);
  }

  requireFeature(ctx: RequestContext, feature: PlanFeature): void {
    if (!this.hasFeature(ctx, feature))
      throw new AppError(403, 'feature_not_in_plan', 'This feature is not in your plan');
  }

  holdsAnywhere(ctx: RequestContext, permissionKey: string): boolean {
    return holdsAnywhere(requireMember(ctx).grants, permissionKey);
  }

  can(ctx: RequestContext, permissionKey: string, target: Target): boolean {
    const member = requireMember(ctx);
    return can(member.grants, permissionKey, target, member.subject);
  }

  /** Scope check for a loaded resource. */
  authorize(ctx: RequestContext, permissionKey: string, target: Target): void {
    this.checkEntitlement(requireTenant(ctx), permissionKey);
    if (!this.can(ctx, permissionKey, target)) throw forbidden();
  }

  /**
   * May the caller give `permissions` (a role's) at `scope`? They need
   * members.manage over the scope's location, and must themselves hold every
   * sensitive permission (money, roles, settings, publishing) the role would
   * confer there. Non-sensitive permissions can be granted by anyone who manages
   * members at that location, so a Principal can appoint Subject Teachers.
   */
  async assertCanAssign(
    ctx: RequestContext,
    trx: TenantTrx,
    permissions: readonly string[],
    scope: Scope,
  ): Promise<void> {
    const targets = await scopeTargets(trx, scope);
    if (targets === null)
      throw new AppError(
        400,
        'invalid_scope',
        'The branch, department, group or subject was not found',
      );
    if (targets === 'personal') {
      if (!this.holdsAnywhere(ctx, 'members.manage')) throw forbidden();
      return;
    }
    for (const t of targets)
      if (!this.can(ctx, 'members.manage', t)) throw forbidden('You cannot manage members there');
    const missing = permissions.filter((key) => {
      const def = getPermission(key);
      if (!def?.sensitive || !def.scopes.includes(scope.type)) return false;
      return !targets.every((t) => this.can(ctx, key, t));
    });
    if (missing.length) {
      throw new AppError(
        403,
        'escalation',
        'You cannot give permissions you do not hold yourself',
        { permissions: missing },
      );
    }
  }

  grantsFor(ctx: RequestContext): Grant[] {
    return requireMember(ctx).grants;
  }
}
