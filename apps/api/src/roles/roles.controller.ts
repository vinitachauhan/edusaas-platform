import { Body, Controller, Get, Param, Patch, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { getPermission, SCOPE_TYPES, type ScopeType } from '@edusaas/permissions';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { assertNotLockedOut } from './lockout';

const scopeType = z.enum(SCOPE_TYPES);
const roleBody = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().max(500).default(''),
  permissions: z.array(z.string()).max(300),
  allowedScopes: z.array(scopeType).min(1),
  defaultScope: scopeType,
  requiresMfa: z.boolean().default(false),
});
const rolePatch = roleBody.partial().extend({ enabled: z.boolean().optional() });

function validatePermissions(keys: string[], allowedScopes: readonly ScopeType[]) {
  const unknown = keys.filter((k) => !getPermission(k));
  if (unknown.length)
    throw badRequest('unknown_permission', 'Unknown permissions', { permissions: unknown });
  const unusable = keys.filter(
    (k) => !getPermission(k)!.scopes.some((s) => allowedScopes.includes(s)),
  );
  if (unusable.length) {
    throw badRequest(
      'permission_scope_mismatch',
      'These permissions cannot apply at any of the role’s scopes',
      { permissions: unusable },
    );
  }
}

const uniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505';

@Controller('v1/roles')
export class RolesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  private async load(trx: TenantTrx, roleId: string) {
    const role = await trx
      .selectFrom('app.role')
      .select([
        'id',
        'template_key',
        'name',
        'description',
        'default_scope',
        'allowed_scopes',
        'requires_mfa',
        'enabled',
      ])
      .where('id', '=', roleId)
      .executeTakeFirst();
    if (!role) return null;
    const perms = await trx
      .selectFrom('app.role_permission')
      .select('permission_key')
      .where('role_id', '=', roleId)
      .execute();
    return { ...role, permissions: perms.map((p) => p.permission_key).sort() };
  }

  @Get()
  @RequirePermission('roles.view')
  async list(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'roles.view', {});
    return this.db.run(ctx, async (trx) => {
      const roles = await trx.selectFrom('app.role').select('id').orderBy('name').execute();
      return Promise.all(roles.map((r) => this.load(trx, r.id)));
    });
  }

  @Post()
  @RequirePermission('roles.manage')
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'roles.manage', {});
    const b = parse(roleBody, body);
    if (!b.allowedScopes.includes(b.defaultScope))
      throw badRequest('invalid_default_scope', 'Default scope must be one of the allowed scopes');
    const permissions = [...new Set(b.permissions)];
    validatePermissions(permissions, b.allowedScopes);
    return this.db.run(ctx, async (trx) => {
      const tenantId = ctx.tenant!.tenantId;
      let role;
      try {
        role = await trx
          .insertInto('app.role')
          .values({
            tenant_id: tenantId,
            name: b.name,
            description: b.description,
            default_scope: b.defaultScope,
            allowed_scopes: b.allowedScopes,
            requires_mfa: b.requiresMfa,
          })
          .returning('id')
          .executeTakeFirstOrThrow();
      } catch (e) {
        if (uniqueViolation(e))
          throw conflict('role_name_taken', 'A role with this name already exists');
        throw e;
      }
      if (permissions.length) {
        await trx
          .insertInto('app.role_permission')
          .values(
            permissions.map((k) => ({ tenant_id: tenantId, role_id: role.id, permission_key: k })),
          )
          .execute();
      }
      await this.audit.record(
        trx,
        ctx,
        'role.created',
        { type: 'role', id: role.id },
        { name: b.name, permissions },
      );
      return this.load(trx, role.id);
    });
  }

  /** Rename, describe, switch off or change permissions (template roles included, as the draft allows). */
  @Patch(':roleId')
  @RequirePermission('roles.manage')
  async update(@Param('roleId') roleId: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'roles.manage', {});
    const id = parse(uuid, roleId);
    const b = parse(rolePatch, body);
    return this.db.run(ctx, async (trx) => {
      const before = await this.load(trx, id);
      if (!before) throw notFound('Role');
      const allowedScopes = (b.allowedScopes ?? before.allowed_scopes) as ScopeType[];
      const defaultScope = b.defaultScope ?? before.default_scope;
      if (!allowedScopes.includes(defaultScope))
        throw badRequest(
          'invalid_default_scope',
          'Default scope must be one of the allowed scopes',
        );
      const permissions = b.permissions ? [...new Set(b.permissions)] : before.permissions;
      validatePermissions(permissions, allowedScopes);

      try {
        await trx
          .updateTable('app.role')
          .set({
            name: b.name ?? before.name,
            description: b.description ?? before.description,
            allowed_scopes: allowedScopes,
            default_scope: defaultScope,
            requires_mfa: b.requiresMfa ?? before.requires_mfa,
            enabled: b.enabled ?? before.enabled,
            updated_at: new Date(),
          })
          .where('id', '=', id)
          .execute();
      } catch (e) {
        if (uniqueViolation(e))
          throw conflict('role_name_taken', 'A role with this name already exists');
        throw e;
      }
      const added = permissions.filter((p) => !before.permissions.includes(p));
      const removed = before.permissions.filter((p) => !permissions.includes(p));
      if (removed.length)
        await trx
          .deleteFrom('app.role_permission')
          .where('role_id', '=', id)
          .where('permission_key', 'in', removed)
          .execute();
      if (added.length) {
        await trx
          .insertInto('app.role_permission')
          .values(
            added.map((k) => ({ tenant_id: ctx.tenant!.tenantId, role_id: id, permission_key: k })),
          )
          .execute();
      }
      await assertNotLockedOut(trx);
      const after = (await this.load(trx, id))!;
      await this.audit.record(
        trx,
        ctx,
        'role.updated',
        { type: 'role', id },
        {
          changes: Object.fromEntries(
            (['name', 'description', 'enabled', 'requires_mfa', 'default_scope'] as const)
              .filter((k) => before[k] !== after[k])
              .map((k) => [k, { from: before[k], to: after[k] }]),
          ),
          permissionsAdded: added,
          permissionsRemoved: removed,
        },
      );
      return after;
    });
  }
}
