import { Inject, Injectable } from '@nestjs/common';
import { z } from '@edusaas/config';
import type { Scope } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { scopeColumns } from '../authz/scope-resolver';
import { scopeInput, toScope } from '../authz/scope-input';
import { assertWithinLimit, NON_STAFF_TEMPLATES } from '../billing/plan-limits';
import { AppError, badRequest, conflict } from '../common/errors';
import { requireTenant, type RequestContext } from '../common/request-context';
import { uuid } from '../common/validation';
import { AccountsService } from '../identity/accounts.service';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { TenantPools } from '../tenancy/tenant-pools.service';

export const assignmentInput = z.object({ roleId: uuid, scope: scopeInput });

export interface InviteInput {
  identifier: string;
  displayName: string;
  assignments: z.infer<typeof assignmentInput>[];
}

/**
 * Inviting people and giving them roles. Used by the members screen and by the
 * "invite to the app" action on student, parent and staff records (ADR 0007 §4).
 */
@Injectable()
export class MembersService {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly accounts: AccountsService,
    private readonly pools: TenantPools,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
  ) {}

  async roleFor(trx: TenantTrx, roleId: string, scope: Scope) {
    const role = await trx
      .selectFrom('app.role')
      .select(['id', 'name', 'enabled', 'allowed_scopes', 'template_key'])
      .where('id', '=', roleId)
      .executeTakeFirst();
    if (!role) throw badRequest('invalid_role', 'Role not found');
    if (!role.enabled) throw badRequest('role_disabled', `The role "${role.name}" is switched off`);
    if (!role.allowed_scopes.includes(scope.type)) {
      throw badRequest(
        'scope_not_allowed',
        `"${role.name}" cannot be given at ${scope.type} scope`,
        { allowedScopes: role.allowed_scopes },
      );
    }
    const perms = await trx
      .selectFrom('app.role_permission')
      .select('permission_key')
      .where('role_id', '=', roleId)
      .execute();
    return { ...role, permissions: perms.map((p) => p.permission_key) };
  }

  async assign(
    trx: TenantTrx,
    ctx: RequestContext,
    membershipId: string,
    input: z.infer<typeof assignmentInput>,
    opts: { ignoreExisting?: boolean } = {},
  ): Promise<string | null> {
    const scope = toScope(input.scope);
    const role = await this.roleFor(trx, input.roleId, scope);
    await this.authz.assertCanAssign(ctx, trx, role.permissions, scope);
    if (opts.ignoreExisting) {
      // Checked first: a failed insert would abort the whole transaction.
      const existing = await trx
        .selectFrom('app.role_assignment')
        .select('id')
        .where('membership_id', '=', membershipId)
        .where('role_id', '=', role.id)
        .where('scope_type', '=', scope.type)
        .executeTakeFirst();
      if (existing && (scope.type === 'self' || scope.type === 'linked_children')) return null;
    }
    try {
      const row = await trx
        .insertInto('app.role_assignment')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          membership_id: membershipId,
          role_id: role.id,
          created_by_membership_id: ctx.member?.membershipId ?? null,
          ...scopeColumns(scope),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'role.assigned',
        { type: 'membership', id: membershipId },
        { assignmentId: row.id, roleId: role.id, roleName: role.name, scope },
      );
      return row.id;
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict('already_assigned', `Already has "${role.name}" there`);
      throw e;
    }
  }

  /**
   * Invites a person by email or phone and gives them roles. Existing members just get
   * the new roles. `link` runs in the same transaction once the membership exists.
   */
  async invite(
    ctx: RequestContext,
    b: InviteInput,
    link?: (trx: TenantTrx, membershipId: string) => Promise<void>,
    opts: { ignoreExisting?: boolean } = {},
  ) {
    const tenant = requireTenant(ctx);
    const identifier = this.accounts.parseIdentifier(b.identifier, tenant.country);

    // Check every assignment before creating anything, so a refused invite leaves no account behind.
    await this.db.run(ctx, async (trx) => {
      for (const a of b.assignments) {
        const scope = toScope(a.scope);
        const role = await this.roleFor(trx, a.roleId, scope);
        await this.authz.assertCanAssign(ctx, trx, role.permissions, scope);
      }
    });

    const account = await this.accounts.ensureAccount(identifier, b.displayName);
    // A dedicated database holds its own copy of members' profiles (ADR 0015 section 2).
    await this.pools.mirrorProfiles(requireTenant(ctx).tenantId, [account.userId]);
    const result = await this.db.run(ctx, async (trx) => {
      let membership = await trx
        .selectFrom('app.membership')
        .select(['id', 'status'])
        .where('user_id', '=', account.userId)
        .executeTakeFirst();
      if (!membership) {
        // Plan staff limit (ADR 0005 §7): students and parents do not count.
        const roles = await trx
          .selectFrom('app.role')
          .select('template_key')
          .where(
            'id',
            'in',
            b.assignments.map((a) => a.roleId),
          )
          .execute();
        if (
          roles.some(
            (r) =>
              !r.template_key ||
              !(NON_STAFF_TEMPLATES as readonly string[]).includes(r.template_key),
          )
        )
          await assertWithinLimit(trx, tenant, 'staff');
        membership = await trx
          .insertInto('app.membership')
          .values({ tenant_id: tenant.tenantId, user_id: account.userId, status: 'active' })
          .returning(['id', 'status'])
          .executeTakeFirstOrThrow();
        await this.audit.record(
          trx,
          ctx,
          'member.added',
          { type: 'membership', id: membership.id },
          { displayName: b.displayName, identifierKind: identifier.kind },
        );
      } else if (membership.status === 'suspended') {
        throw new AppError(409, 'member_suspended', 'This member is suspended');
      }
      const assignmentIds = [];
      for (const a of b.assignments)
        assignmentIds.push(await this.assign(trx, ctx, membership.id, a, opts));
      if (link) await link(trx, membership.id);
      return {
        membershipId: membership.id,
        userId: account.userId,
        assignmentIds,
        newMember: assignmentIds.some((a) => a !== null),
      };
    });

    await this.sender.send({
      channel: identifier.kind === 'email' ? 'email' : 'sms',
      to: identifier.value,
      template: 'member_invited',
      params: { organisation: tenant.name, name: b.displayName },
    });
    return result;
  }
}
