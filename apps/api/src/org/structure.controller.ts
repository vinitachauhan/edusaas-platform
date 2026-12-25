import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import {
  GROUP_KINDS,
  type GroupKind,
  kindAllowed,
  resolveTerminology,
  sanitizeOverrides,
} from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { assertWithinLimit } from '../billing/plan-limits';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { optText, phone, termsFor, text, weekdays } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { TenantResolver } from '../tenancy/tenant-resolver.service';
import { GroupTree } from './group-tree';

const groupInput = z.object({
  branchId: uuid,
  parentId: uuid.nullish(),
  kind: z.enum(GROUP_KINDS),
  name: text(120),
  code: optText(20),
  capacity: z.number().int().min(1).max(10000).nullish(),
  academicYearId: uuid.nullish(),
  roomId: uuid.nullish(),
  departmentId: uuid.nullish(),
  sortOrder: z.number().int().min(-1000).max(1000).optional(),
});

const branchInput = z.object({
  name: text(200),
  code: optText(20),
  address: optText(500),
  phone: phone.nullish(),
  workingDays: weekdays.optional(),
});

/** 23505 (unique) → a readable conflict. */
async function unique<T>(p: Promise<T>, message: string): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw conflict('duplicate', message);
    throw e;
  }
}

/**
 * Organisation setup (ADR 0007 §1): branches, departments, subjects and the one group
 * hierarchy (classes and sections, courses and batches…), named in the tenant's words.
 */
@Controller('v1')
export class StructureController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly tenants: TenantResolver,
  ) {}

  /** Everything the setup screens need, filtered to what the caller may see. */
  @Get('structure')
  @RequirePermission('org.structure.view')
  async structure(@Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const terms = termsFor(tenant);
    return this.db.run(ctx, async (trx) => {
      const tree = await GroupTree.load(trx, terms);
      const branches = await trx
        .selectFrom('app.branch')
        .select(['id', 'name', 'code', 'address', 'phone', 'working_days', 'archived_at'])
        .orderBy('name')
        .execute();
      const departments = await trx
        .selectFrom('app.department')
        .select(['id', 'branch_id', 'name'])
        .orderBy('name')
        .execute();
      const subjects = await trx
        .selectFrom('app.subject')
        .select(['id', 'name', 'code', 'department_id'])
        .orderBy('name')
        .execute();
      const years = await trx
        .selectFrom('app.academic_year')
        .select(['id', 'name', 'starts_on', 'ends_on', 'is_current', 'closed_at'])
        .orderBy('starts_on', 'desc')
        .execute();
      const groupVisible = (id: string) =>
        this.authz.can(ctx, 'org.structure.view', tree.target(id));
      const groups = tree.groups.filter((g) => groupVisible(g.id));
      const branchVisible = (id: string) =>
        this.authz.can(ctx, 'org.structure.view', { branchId: id }) ||
        groups.some((g) => g.branch_id === id);
      return {
        orgType: tenant.orgType,
        terminology: terms,
        overrides: sanitizeOverrides(tenant.terminology),
        branches: branches
          .filter((b) => branchVisible(b.id))
          .map((b) => ({
            id: b.id,
            name: b.name,
            code: b.code,
            address: b.address,
            phone: b.phone,
            workingDays: b.working_days,
            archived: !!b.archived_at,
            canManage: this.authz.can(ctx, 'org.structure.manage', { branchId: b.id }),
          })),
        departments: departments
          .filter((d) => branchVisible(d.branch_id))
          .map((d) => ({ id: d.id, branchId: d.branch_id, name: d.name })),
        subjects: subjects.map((s) => ({
          id: s.id,
          name: s.name,
          code: s.code,
          departmentId: s.department_id,
        })),
        academicYears: years.map((y) => ({
          id: y.id,
          name: y.name,
          startsOn: y.starts_on,
          endsOn: y.ends_on,
          isCurrent: y.is_current,
          closed: !!y.closed_at,
        })),
        groups: groups.map((g) => tree.view(g)),
      };
    });
  }

  // ---------------------------------------------------------------- terminology

  @Patch('tenant/terminology')
  @RequirePermission('tenant.settings.manage')
  async terminology(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    this.authz.authorize(ctx, 'tenant.settings.manage', {});
    const overrides = sanitizeOverrides(parse(z.record(z.string(), z.unknown()), body));
    await this.db.run(ctx, async (trx) => {
      await trx
        .updateTable('app.tenant')
        .set({ terminology: JSON.stringify(overrides) as never, updated_at: new Date() })
        .execute();
      await this.audit.record(trx, ctx, 'tenant.terminology_changed', null, { overrides });
    });
    this.tenants.invalidate(tenant.tenantId, tenant.subdomain);
    return { terminology: resolveTerminology(tenant.orgType, overrides), overrides };
  }

  // ---------------------------------------------------------------- branches

  @Post('branches')
  @RequirePermission('branches.manage')
  async createBranch(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    this.authz.authorize(ctx, 'branches.manage', {});
    const b = parse(branchInput, body);
    return this.db.run(ctx, async (trx) => {
      await assertWithinLimit(trx, tenant, 'branches');
      const row = await unique(
        trx
          .insertInto('app.branch')
          .values({
            tenant_id: tenant.tenantId,
            name: b.name,
            code: b.code,
            address: b.address,
            phone: b.phone ?? null,
            // India works Monday to Saturday by default, elsewhere Monday to Friday (ADR 0007 §2).
            working_days:
              b.workingDays ?? (tenant.country === 'IN' ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5]),
          })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow(),
        'A branch with this name already exists',
      );
      await this.audit.record(
        trx,
        ctx,
        'branch.created',
        { type: 'branch', id: row.id },
        { name: b.name },
      );
      return row;
    });
  }

  @Patch('branches/:branchId')
  @RequirePermission('org.structure.manage')
  async updateBranch(
    @Param('branchId') branchId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, branchId);
    const b = parse(branchInput.partial().extend({ archived: z.boolean().optional() }), body);
    return this.db.run(ctx, async (trx) => {
      const branch = await trx
        .selectFrom('app.branch')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!branch) throw notFound('Branch');
      // Renaming or archiving a branch is tenant administration; hours and address are branch setup.
      if (b.name !== undefined || b.archived !== undefined)
        this.authz.authorize(ctx, 'branches.manage', {});
      else this.authz.authorize(ctx, 'org.structure.manage', { branchId: id });
      if (b.archived) {
        const live = await trx
          .selectFrom('app.branch')
          .select('id')
          .where('archived_at', 'is', null)
          .execute();
        if (live.length <= 1) throw conflict('last_branch', 'The last branch cannot be archived');
      }
      await unique(
        trx
          .updateTable('app.branch')
          .set({
            ...(b.name !== undefined ? { name: b.name } : {}),
            ...(b.code !== undefined ? { code: b.code } : {}),
            ...(b.address !== undefined ? { address: b.address } : {}),
            ...(b.phone !== undefined ? { phone: b.phone ?? null } : {}),
            ...(b.workingDays ? { working_days: b.workingDays } : {}),
            ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
          })
          .where('id', '=', id)
          .execute(),
        'A branch with this name already exists',
      );
      await this.audit.record(
        trx,
        ctx,
        'branch.updated',
        { type: 'branch', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  // ---------------------------------------------------------------- departments and subjects

  @Post('departments')
  @RequirePermission('org.structure.manage')
  async createDepartment(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ branchId: uuid, name: text(120) }), body);
    this.authz.authorize(ctx, 'org.structure.manage', { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.branchExists(trx, b.branchId);
      const row = await unique(
        trx
          .insertInto('app.department')
          .values({ tenant_id: requireTenant(ctx).tenantId, branch_id: b.branchId, name: b.name })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow(),
        'This branch already has a department with this name',
      );
      await this.audit.record(trx, ctx, 'department.created', { type: 'department', id: row.id });
      return row;
    });
  }

  @Post('subjects')
  @RequirePermission('org.structure.manage')
  async createSubject(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ name: text(120), code: optText(20), departmentId: uuid.nullish() }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      if (b.departmentId) {
        const d = await trx
          .selectFrom('app.department')
          .select('branch_id')
          .where('id', '=', b.departmentId)
          .executeTakeFirst();
        if (!d) throw notFound('Department');
        this.authz.authorize(ctx, 'org.structure.manage', {
          branchId: d.branch_id,
          departmentIds: [b.departmentId],
        });
      } else {
        // Subjects without a department are shared by every branch.
        this.authz.authorize(ctx, 'org.structure.manage', {});
      }
      const row = await unique(
        trx
          .insertInto('app.subject')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            name: b.name,
            code: b.code,
            department_id: b.departmentId ?? null,
          })
          .returning(['id', 'name'])
          .executeTakeFirstOrThrow(),
        'A subject with this name already exists',
      );
      await this.audit.record(trx, ctx, 'subject.created', { type: 'subject', id: row.id });
      return row;
    });
  }

  // ---------------------------------------------------------------- groups

  @Post('groups')
  @RequirePermission('org.structure.manage')
  async createGroup(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const terms = termsFor(tenant);
    const b = parse(groupInput, body);
    this.authz.authorize(ctx, 'org.structure.manage', { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.branchExists(trx, b.branchId);
      const tree = await GroupTree.load(trx, terms);
      let parentKind: GroupKind | null = null;
      if (b.parentId) {
        const parent = tree.get(b.parentId);
        if (!parent || parent.branch_id !== b.branchId)
          throw badRequest('invalid_parent', 'The parent group is not in this branch');
        parentKind = parent.kind;
      }
      if (!kindAllowed(terms, parentKind, b.kind))
        throw badRequest(
          'invalid_kind',
          parentKind
            ? `A ${terms.kinds[b.kind]?.singular ?? b.kind} cannot be placed under a ${terms.kinds[parentKind].singular}`
            : `This organisation does not use ${terms.kinds[b.kind]?.plural ?? b.kind}`,
        );
      await this.refsExist(trx, b);
      const row = await unique(
        trx
          .insertInto('app.academic_group')
          .values({
            tenant_id: tenant.tenantId,
            branch_id: b.branchId,
            parent_id: b.parentId ?? null,
            kind: b.kind,
            name: b.name,
            code: b.code,
            capacity: b.capacity ?? null,
            academic_year_id: b.academicYearId ?? null,
            room_id: b.roomId ?? null,
            department_id: b.departmentId ?? null,
            sort_order: b.sortOrder ?? 0,
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
        'A group with this name already exists here',
      );
      await this.audit.record(
        trx,
        ctx,
        'group.created',
        { type: 'group', id: row.id },
        { kind: b.kind, name: b.name },
      );
      const after = await GroupTree.load(trx, terms);
      return after.view(after.get(row.id)!);
    });
  }

  @Patch('groups/:groupId')
  @RequirePermission('org.structure.manage')
  async updateGroup(
    @Param('groupId') groupId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, groupId);
    const terms = termsFor(requireTenant(ctx));
    const b = parse(
      groupInput
        .omit({ branchId: true, parentId: true, kind: true })
        .partial()
        .extend({ archived: z.boolean().optional() }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await GroupTree.load(trx, terms);
      const g = tree.get(id);
      if (!g) throw notFound('Group');
      this.authz.authorize(ctx, 'org.structure.manage', tree.target(id));
      await this.refsExist(trx, b);
      await unique(
        trx
          .updateTable('app.academic_group')
          .set({
            ...(b.name !== undefined ? { name: b.name } : {}),
            ...(b.code !== undefined ? { code: b.code } : {}),
            ...(b.capacity !== undefined ? { capacity: b.capacity ?? null } : {}),
            ...(b.academicYearId !== undefined
              ? { academic_year_id: b.academicYearId ?? null }
              : {}),
            ...(b.roomId !== undefined ? { room_id: b.roomId ?? null } : {}),
            ...(b.departmentId !== undefined ? { department_id: b.departmentId ?? null } : {}),
            ...(b.sortOrder !== undefined ? { sort_order: b.sortOrder } : {}),
            ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
          })
          .where('id', '=', id)
          .execute(),
        'A group with this name already exists here',
      );
      await this.audit.record(
        trx,
        ctx,
        'group.updated',
        { type: 'group', id },
        { fields: Object.keys(b) },
      );
      const after = await GroupTree.load(trx, terms);
      return after.view(after.get(id)!);
    });
  }

  /** Only an empty group can be deleted; groups with history are archived instead. */
  @Delete('groups/:groupId')
  @HttpCode(204)
  @RequirePermission('org.structure.manage')
  async deleteGroup(@Param('groupId') groupId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, groupId);
    await this.db.run(ctx, async (trx) => {
      const tree = await GroupTree.load(trx, termsFor(requireTenant(ctx)));
      if (!tree.get(id)) throw notFound('Group');
      this.authz.authorize(ctx, 'org.structure.manage', tree.target(id));
      const ids = tree.descendants(id);
      const used = await trx
        .selectFrom('app.student')
        .select('id')
        .where('group_id', 'in', ids)
        .limit(1)
        .executeTakeFirst();
      const history = await trx
        .selectFrom('app.student_enrolment')
        .select('id')
        .where('group_id', 'in', ids)
        .limit(1)
        .executeTakeFirst();
      if (used || history)
        throw conflict('group_in_use', 'This group has students or history. Archive it instead');
      if (ids.length > 1)
        throw conflict('group_has_children', 'Delete or move the groups inside it first');
      await trx.deleteFrom('app.academic_group').where('id', '=', id).execute();
      await this.audit.record(trx, ctx, 'group.deleted', { type: 'group', id });
    });
  }

  private async branchExists(trx: TenantTrx, id: string) {
    const b = await trx
      .selectFrom('app.branch')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!b) throw notFound('Branch');
  }

  private async refsExist(
    trx: TenantTrx,
    b: { academicYearId?: string | null; roomId?: string | null; departmentId?: string | null },
  ) {
    const check = async (
      table: 'app.academic_year' | 'app.room' | 'app.department',
      id?: string | null,
    ) => {
      if (!id) return;
      const r = await trx.selectFrom(table).select('id').where('id', '=', id).executeTakeFirst();
      if (!r)
        throw badRequest(
          'invalid_reference',
          'A referenced year, room or department was not found',
        );
    };
    await check('app.academic_year', b.academicYearId);
    await check('app.room', b.roomId);
    await check('app.department', b.departmentId);
  }
}
