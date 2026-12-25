import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { getPermission } from '@edusaas/permissions';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { groupTarget } from '../authz/scope-resolver';
import { TenantDb } from '../tenancy/tenant-db.service';

/**
 * Class Representatives: read-only plus notices by default; the Class Teacher can
 * grant or remove extra permissions (draft, decisions log). A grant can never
 * exceed what the Class Teacher holds for that section.
 */
@Controller('v1')
export class DelegationsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  @Get('groups/:groupId/delegations')
  @RequirePermission('delegations.manage')
  async list(@Param('groupId') groupId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, groupId);
    return this.db.run(ctx, async (trx) => {
      const target = await groupTarget(trx, id);
      if (!target) throw notFound('Group');
      this.authz.authorize(ctx, 'delegations.manage', target);
      return trx
        .selectFrom('app.delegated_grant')
        .select([
          'id',
          'grantee_membership_id',
          'grantor_membership_id',
          'permission_key',
          'created_at',
        ])
        .where('group_id', '=', id)
        .where('revoked_at', 'is', null)
        .orderBy('created_at')
        .execute();
    });
  }

  @Post('groups/:groupId/delegations')
  @RequirePermission('delegations.manage')
  async grant(
    @Param('groupId') groupId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, groupId);
    const b = parse(z.object({ granteeMembershipId: uuid, permission: z.string() }), body);
    const def = getPermission(b.permission);
    if (!def?.delegable)
      throw badRequest(
        'not_delegable',
        'This permission cannot be delegated to a Class Representative',
      );
    return this.db.run(ctx, async (trx) => {
      const target = await groupTarget(trx, id);
      if (!target) throw notFound('Group');
      this.authz.authorize(ctx, 'delegations.manage', target);
      if (!this.authz.can(ctx, b.permission, target))
        throw forbidden('You can only delegate what you hold for this section');

      const isRep = await trx
        .selectFrom('app.role_assignment as ra')
        .innerJoin('app.role as r', 'r.id', 'ra.role_id')
        .select('ra.id')
        .where('ra.membership_id', '=', b.granteeMembershipId)
        .where('ra.group_id', '=', id)
        .where('r.template_key', '=', 'class_representative')
        .where('r.enabled', '=', true)
        .executeTakeFirst();
      if (!isRep)
        throw badRequest(
          'not_class_representative',
          'Delegate only to a Class Representative of this section',
        );

      try {
        const row = await trx
          .insertInto('app.delegated_grant')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            group_id: id,
            grantor_membership_id: requireMember(ctx).membershipId,
            grantee_membership_id: b.granteeMembershipId,
            permission_key: b.permission,
          })
          .returning(['id', 'created_at'])
          .executeTakeFirstOrThrow();
        await this.audit.record(
          trx,
          ctx,
          'delegation.granted',
          { type: 'delegated_grant', id: row.id },
          {
            groupId: id,
            granteeMembershipId: b.granteeMembershipId,
            permission: b.permission,
          },
        );
        return {
          id: row.id,
          permission: b.permission,
          groupId: id,
          granteeMembershipId: b.granteeMembershipId,
          createdAt: row.created_at,
        };
      } catch (e) {
        if ((e as { code?: string }).code === '23505')
          throw conflict('already_granted', 'Already granted');
        throw e;
      }
    });
  }

  @Delete('delegations/:delegationId')
  @RequirePermission('delegations.manage')
  @HttpCode(204)
  async revoke(@Param('delegationId') delegationId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, delegationId);
    await this.db.run(ctx, async (trx) => {
      const d = await trx
        .selectFrom('app.delegated_grant')
        .select(['id', 'group_id', 'grantee_membership_id', 'permission_key'])
        .where('id', '=', id)
        .where('revoked_at', 'is', null)
        .executeTakeFirst();
      if (!d) throw notFound('Delegation');
      const target = await groupTarget(trx, d.group_id);
      if (!target) throw notFound('Delegation');
      this.authz.authorize(ctx, 'delegations.manage', target);
      await trx
        .updateTable('app.delegated_grant')
        .set({ revoked_at: new Date(), revoked_by_membership_id: requireMember(ctx).membershipId })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'delegation.revoked',
        { type: 'delegated_grant', id },
        {
          groupId: d.group_id,
          granteeMembershipId: d.grantee_membership_id,
          permission: d.permission_key,
        },
      );
    });
  }
}
