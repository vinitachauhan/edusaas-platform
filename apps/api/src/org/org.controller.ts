import { Controller, Get, Param } from '@nestjs/common';
import { notFound } from '../common/errors';
import { groupDisplayName } from '@edusaas/domain';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { termsFor } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { groupTarget } from '../authz/scope-resolver';
import { TenantDb } from '../tenancy/tenant-db.service';

/** Read access to one group (setup lives in StructureController, students in StudentsController). */
@Controller('v1')
export class OrgController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
  ) {}

  @Get('branches')
  @RequirePermission('branches.view')
  async branches(@Ctx() ctx: RequestContext) {
    const rows = await this.db.run(ctx, (trx) =>
      trx.selectFrom('app.branch').select(['id', 'name', 'code']).orderBy('name').execute(),
    );
    return rows.filter((b) => this.authz.can(ctx, 'branches.view', { branchId: b.id }));
  }

  @Get('groups/:groupId')
  @RequirePermission('org.structure.view')
  async group(@Param('groupId') groupId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, groupId);
    return this.db.run(ctx, async (trx) => {
      const target = await groupTarget(trx, id);
      if (!target) throw notFound('Group');
      this.authz.authorize(ctx, 'org.structure.view', target);
      const chain = await trx
        .selectFrom('app.academic_group')
        .select(['id', 'name', 'kind', 'parent_id', 'branch_id'])
        .where('id', 'in', target.groupIds)
        .execute();
      const byId = new Map(chain.map((g) => [g.id, g]));
      const self = byId.get(id)!;
      const top = [...target.groupIds].reverse().map((g) => byId.get(g)!);
      return {
        ...self,
        displayName: groupDisplayName(top, termsFor(requireTenant(ctx))),
        ancestors: target.groupIds.slice(1).map((g) => byId.get(g)),
      };
    });
  }
}
