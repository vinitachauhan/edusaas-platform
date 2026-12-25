import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { z } from '@edusaas/config';
import { AppError, conflict, notFound, parse, uuid } from '@edusaas/http';
import {
  PLATFORM_AREAS,
  PLATFORM_PERMISSIONS,
  PRIVILEGED_PLATFORM_PERMISSIONS,
} from '@edusaas/permissions';
import { PlatformAudit } from '../audit/platform-audit.service';
import { RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { AccessService } from './access.service';

const roleBody = z.object({
  name: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).default(''),
  permissions: z.array(z.string().max(100)).max(100),
});

/** The custom role builder (ADR 0004). */
@Controller('v1')
export class RolesController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly access: AccessService,
    private readonly audit: PlatformAudit,
  ) {}

  /** The catalogue the builder shows, grouped by area. */
  @RequirePlatform('platform.staff.view', 'platform.staff.manage', 'platform.roles.manage')
  @Get('platform-permissions')
  catalogue() {
    return {
      areas: PLATFORM_AREAS,
      permissions: PLATFORM_PERMISSIONS.map((p) => ({
        ...p,
        privileged: PRIVILEGED_PLATFORM_PERMISSIONS.has(p.key),
      })),
    };
  }

  @RequirePlatform('platform.staff.view', 'platform.staff.manage', 'platform.roles.manage')
  @Get('roles')
  async list() {
    const roles = await this.db
      .selectFrom('platform.role')
      .selectAll()
      .orderBy('is_system', 'desc')
      .orderBy('name')
      .execute();
    const perms = await this.access.rolePermissions(roles.map((r) => r.id));
    const counts = await this.db
      .selectFrom('platform.staff_role')
      .select(['role_id', (eb) => eb.fn.countAll<string>().as('n')])
      .groupBy('role_id')
      .execute();
    return roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      templateKey: r.template_key,
      system: r.is_system,
      enabled: r.enabled,
      permissions: (perms.get(r.id) ?? []).sort(),
      staffCount: Number(counts.find((c) => c.role_id === r.id)?.n ?? 0),
    }));
  }

  @RequirePlatform('platform.roles.manage')
  @Post('roles')
  async create(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(roleBody, body);
    const permissions = AccessService.validatePermissions(b.permissions);
    this.access.assertCanConfer(me.permissions, permissions);
    try {
      return await this.db.transaction().execute(async (trx) => {
        const r = await trx
          .insertInto('platform.role')
          .values({ name: b.name, description: b.description })
          .returning('id')
          .executeTakeFirstOrThrow();
        if (permissions.length)
          await trx
            .insertInto('platform.role_permission')
            .values(permissions.map((k) => ({ role_id: r.id, permission_key: k })))
            .execute();
        await this.audit.record(
          me,
          {
            action: 'role.created',
            target: { type: 'role', id: r.id },
            metadata: { name: b.name, permissions },
          },
          trx,
        );
        return { id: r.id };
      });
    } catch (e) {
      if ((e as { code?: string }).code === '23505')
        throw conflict('role_name_taken', 'A role with this name already exists');
      throw e;
    }
  }

  @RequirePlatform('platform.roles.manage')
  @Patch('roles/:id')
  async update(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const role = await this.editable(id);
    const b = parse(roleBody.partial().extend({ enabled: z.boolean().optional() }), body);
    const before = (await this.access.rolePermissions([role.id])).get(role.id) ?? [];
    const after = b.permissions ? AccessService.validatePermissions(b.permissions) : before;
    const changed = [
      ...after.filter((k) => !before.includes(k)),
      ...before.filter((k) => !after.includes(k)),
    ];
    // Disabling or editing a role changes what its holders can do: same rule as assigning it.
    this.access.assertCanConfer(me.permissions, b.enabled === false ? before : changed);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.role')
        .set({
          ...(b.name ? { name: b.name } : {}),
          ...(b.description !== undefined ? { description: b.description } : {}),
          ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', role.id)
        .execute();
      if (b.permissions) {
        await trx.deleteFrom('platform.role_permission').where('role_id', '=', role.id).execute();
        if (after.length)
          await trx
            .insertInto('platform.role_permission')
            .values(after.map((k) => ({ role_id: role.id, permission_key: k })))
            .execute();
      }
      await this.audit.record(
        me,
        {
          action: 'role.updated',
          target: { type: 'role', id: role.id },
          metadata: {
            name: b.name,
            enabled: b.enabled,
            added: after.filter((k) => !before.includes(k)),
            removed: before.filter((k) => !after.includes(k)),
          },
        },
        trx,
      );
    });
    return { id: role.id };
  }

  @RequirePlatform('platform.roles.manage')
  @Delete('roles/:id')
  @HttpCode(204)
  async remove(@Staff() me: StaffContext, @Param('id') id: string) {
    const role = await this.editable(id);
    const used = await this.db
      .selectFrom('platform.staff_role')
      .select('staff_id')
      .where('role_id', '=', role.id)
      .limit(1)
      .executeTakeFirst();
    if (used) throw conflict('role_in_use', 'Remove this role from everyone who has it first');
    await this.db.deleteFrom('platform.role').where('id', '=', role.id).execute();
    await this.audit.record(me, {
      action: 'role.deleted',
      target: { type: 'role', id: role.id },
      metadata: { name: role.name },
    });
  }

  private async editable(id: string) {
    const role = await this.db
      .selectFrom('platform.role')
      .select(['id', 'name', 'is_system'])
      .where('id', '=', parse(uuid, id))
      .executeTakeFirst();
    if (!role) throw notFound('Role');
    if (role.is_system) throw new AppError(409, 'system_role', 'Super Admin cannot be changed');
    return role;
  }
}
