import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { AppError } from '@edusaas/http';
import {
  missingForAssignment,
  PLATFORM_PERMISSIONS,
  PLATFORM_ROLE_TEMPLATES,
} from '@edusaas/permissions';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

const KNOWN = new Set(PLATFORM_PERMISSIONS.map((p) => p.key));

/**
 * Platform roles in the database. The eight templates are created on start-up;
 * system roles (Super Admin) are also kept in step with the catalogue, so a new
 * permission reaches Super Admins without a migration. Other template roles can
 * be edited afterwards and are left alone.
 */
@Injectable()
export class AccessService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Access');

  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  async onApplicationBootstrap() {
    await this.syncTemplates();
  }

  async syncTemplates(): Promise<void> {
    for (const t of PLATFORM_ROLE_TEMPLATES) {
      await this.db.transaction().execute(async (trx) => {
        const existing = await trx
          .selectFrom('platform.role')
          .select('id')
          .where('template_key', '=', t.key)
          .executeTakeFirst();
        if (existing && !t.system) return;
        const id =
          existing?.id ??
          (
            await trx
              .insertInto('platform.role')
              .values({
                template_key: t.key,
                name: t.name,
                description: t.description,
                is_system: !!t.system,
              })
              .returning('id')
              .executeTakeFirstOrThrow()
          ).id;
        if (existing) {
          await trx
            .updateTable('platform.role')
            .set({ name: t.name, description: t.description, enabled: true })
            .where('id', '=', id)
            .execute();
          await trx.deleteFrom('platform.role_permission').where('role_id', '=', id).execute();
        } else {
          this.logger.log(`Created platform role "${t.name}"`);
        }
        await trx
          .insertInto('platform.role_permission')
          .values(t.permissions.map((k) => ({ role_id: id, permission_key: k })))
          .execute();
      });
    }
  }

  static validatePermissions(keys: readonly string[]): string[] {
    const unknown = keys.filter((k) => !KNOWN.has(k));
    if (unknown.length)
      throw new AppError(400, 'unknown_permission', `Unknown permissions: ${unknown.join(', ')}`);
    return [...new Set(keys)];
  }

  async rolePermissions(roleIds: readonly string[]): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>(roleIds.map((id) => [id, []]));
    if (!roleIds.length) return out;
    const rows = await this.db
      .selectFrom('platform.role_permission')
      .select(['role_id', 'permission_key'])
      .where('role_id', 'in', roleIds)
      .execute();
    for (const r of rows) out.get(r.role_id)?.push(r.permission_key);
    return out;
  }

  /** The escalation rule (ADR 0004): you must hold every privileged permission you give or take. */
  assertCanConfer(held: ReadonlySet<string>, permissions: readonly string[]): void {
    const missing = missingForAssignment(held, permissions);
    if (missing.length)
      throw new AppError(
        403,
        'escalation',
        'You can only give or take away powers you hold yourself',
        { missing },
      );
  }

  async superAdminRoleId(): Promise<string> {
    const r = await this.db
      .selectFrom('platform.role')
      .select('id')
      .where('template_key', '=', 'super_admin')
      .executeTakeFirstOrThrow();
    return r.id;
  }

  /** Active staff holding the Super Admin role. */
  async activeSuperAdmins(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('platform.staff_role as sr')
      .innerJoin('platform.role as r', 'r.id', 'sr.role_id')
      .innerJoin('platform.staff as s', 's.id', 'sr.staff_id')
      .select('s.id')
      .where('r.template_key', '=', 'super_admin')
      .where('s.status', '=', 'active')
      .execute();
    return rows.map((r) => r.id);
  }
}
