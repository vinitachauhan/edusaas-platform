import { Body, Controller, Delete, Get, HttpCode, Param, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { notFound } from '../common/errors';
import { Ctx, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { scopeFromRow } from '../authz/scope-resolver';
import { assertNotLockedOut } from '../roles/lockout';
import { TenantDb } from '../tenancy/tenant-db.service';
import { assignmentInput, MembersService } from './members.service';

@Controller('v1/members')
export class MembersController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly members: MembersService,
  ) {}

  /** Lists all members. Needs members.view for the whole organisation (branch-filtered lists come with Phase 5). */
  @Get()
  @RequirePermission('members.view')
  async list(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'members.view', {});
    return this.db.run(ctx, async (trx) => {
      const members = await trx
        .selectFrom('app.membership as m')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .select(['m.id', 'm.status', 'm.created_at', 'u.display_name', 'u.email', 'u.phone'])
        .orderBy('u.display_name')
        .execute();
      const assignments = await trx
        .selectFrom('app.role_assignment as ra')
        .innerJoin('app.role as r', 'r.id', 'ra.role_id')
        .select([
          'ra.id',
          'ra.membership_id',
          'ra.role_id',
          'r.name as role_name',
          'ra.scope_type',
          'ra.branch_id',
          'ra.branch_ids',
          'ra.department_id',
          'ra.group_id',
          'ra.subject_id',
        ])
        .execute();
      return members.map((m) => ({
        id: m.id,
        displayName: m.display_name,
        email: m.email,
        phone: m.phone,
        status: m.status,
        joinedAt: m.created_at,
        assignments: assignments
          .filter((a) => a.membership_id === m.id)
          .map((a) => ({
            id: a.id,
            roleId: a.role_id,
            roleName: a.role_name,
            scope: scopeFromRow(a),
          })),
      }));
    });
  }

  /** Invites a person by email or phone and gives them roles. Existing members just get the new roles. */
  @Post()
  @RequirePermission('members.manage')
  async invite(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        identifier: z.string().min(3).max(254),
        displayName: z.string().trim().min(1).max(200),
        assignments: z.array(assignmentInput).min(1).max(20),
      }),
      body,
    );
    return this.members.invite(ctx, b);
  }

  @Post(':membershipId/assignments')
  @RequirePermission('members.manage')
  async addAssignment(
    @Param('membershipId') membershipId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, membershipId);
    const input = parse(assignmentInput, body);
    return this.db.run(ctx, async (trx) => {
      const m = await trx
        .selectFrom('app.membership')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!m) throw notFound('Member');
      return { assignmentId: await this.members.assign(trx, ctx, id, input) };
    });
  }

  @Delete(':membershipId/assignments/:assignmentId')
  @RequirePermission('members.manage')
  @HttpCode(204)
  async removeAssignment(
    @Param('membershipId') membershipId: string,
    @Param('assignmentId') assignmentId: string,
    @Ctx() ctx: RequestContext,
  ) {
    const mid = parse(uuid, membershipId);
    const aid = parse(uuid, assignmentId);
    await this.db.run(ctx, async (trx) => {
      const a = await trx
        .selectFrom('app.role_assignment')
        .select([
          'id',
          'role_id',
          'scope_type',
          'branch_id',
          'branch_ids',
          'department_id',
          'group_id',
          'subject_id',
        ])
        .where('id', '=', aid)
        .where('membership_id', '=', mid)
        .executeTakeFirst();
      if (!a) throw notFound('Assignment');
      const perms = await trx
        .selectFrom('app.role_permission')
        .select('permission_key')
        .where('role_id', '=', a.role_id)
        .execute();
      const scope = scopeFromRow(a);
      // Removing needs the same power as giving.
      await this.authz.assertCanAssign(
        ctx,
        trx,
        perms.map((p) => p.permission_key),
        scope,
      );
      await trx.deleteFrom('app.role_assignment').where('id', '=', aid).execute();
      // A Class Representative who loses that role also loses what was delegated to them there.
      if (a.group_id) {
        await sql`update app.delegated_grant set revoked_at = now(), revoked_by_membership_id = ${ctx.member?.membershipId ?? null}
          where grantee_membership_id = ${mid} and group_id = ${a.group_id} and revoked_at is null
            and not exists (select 1 from app.role_assignment ra join app.role r on r.id = ra.role_id
                            where ra.membership_id = ${mid} and ra.group_id = ${a.group_id} and r.template_key = 'class_representative')`.execute(
          trx,
        );
      }
      await assertNotLockedOut(trx);
      await this.audit.record(
        trx,
        ctx,
        'role.unassigned',
        { type: 'membership', id: mid },
        { assignmentId: aid, roleId: a.role_id, scope },
      );
    });
  }
}
