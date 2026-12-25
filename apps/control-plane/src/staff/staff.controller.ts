import { Body, Controller, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AppError, conflict, notFound, parse, uuid } from '@edusaas/http';
import { generateToken, hashToken } from '@edusaas/identity';
import { PlatformAudit } from '../audit/platform-audit.service';
import { StaffMfa } from '../auth/staff-mfa.service';
import { StaffSessions } from '../auth/staff-sessions.service';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { AccessService } from './access.service';

const roleIds = z.array(uuid).max(20);

/** Platform staff (ADR 0004): invite-only accounts, roles, disable, access review. */
@Controller('v1/staff')
export class StaffController {
  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly access: AccessService,
    private readonly sessions: StaffSessions,
    private readonly mfa: StaffMfa,
    private readonly audit: PlatformAudit,
  ) {}

  /** Also the access review: who holds what, when they last signed in. */
  @RequirePlatform('platform.staff.view', 'platform.staff.manage')
  @Get()
  async list() {
    const staff = await this.db
      .selectFrom('platform.staff')
      .select(['id', 'email', 'display_name', 'status', 'created_at', 'last_sign_in_at'])
      .orderBy('display_name')
      .execute();
    const roles = await this.db
      .selectFrom('platform.staff_role as sr')
      .innerJoin('platform.role as r', 'r.id', 'sr.role_id')
      .select(['sr.staff_id', 'r.id', 'r.name'])
      .execute();
    return staff.map((s) => ({
      id: s.id,
      email: s.email,
      displayName: s.display_name,
      status: s.status,
      createdAt: s.created_at,
      lastSignInAt: s.last_sign_in_at,
      roles: roles.filter((r) => r.staff_id === s.id).map((r) => ({ id: r.id, name: r.name })),
    }));
  }

  @RequirePlatform('platform.staff.manage')
  @Post('invite')
  async invite(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        email: z.string().trim().toLowerCase().email().max(254),
        displayName: z.string().trim().min(1).max(200),
        roleIds: roleIds.min(1),
      }),
      body,
    );
    await this.checkRoles(me, b.roleIds);
    const existing = await this.db
      .selectFrom('platform.staff')
      .select('id')
      .where('email', '=', b.email)
      .executeTakeFirst();
    if (existing)
      throw conflict('staff_exists', 'Someone with this email is already platform staff');
    const token = generateToken();
    const staffId = await this.db.transaction().execute(async (trx) => {
      const s = await trx
        .insertInto('platform.staff')
        .values({ email: b.email, display_name: b.displayName })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('platform.staff_role')
        .values(b.roleIds.map((r) => ({ staff_id: s.id, role_id: r, granted_by: me.staffId })))
        .execute();
      await trx
        .insertInto('platform.staff_invite')
        .values({
          staff_id: s.id,
          token_hash: hashToken(token),
          invited_by: me.staffId,
          expires_at: this.inviteExpiry(),
        })
        .execute();
      await this.audit.record(
        me,
        {
          action: 'staff.invited',
          target: { type: 'staff', id: s.id },
          metadata: { email: b.email, roleIds: b.roleIds },
        },
        trx,
      );
      return s.id;
    });
    // Email delivery arrives with the notifications phase; until then the inviter passes the link on.
    return { id: staffId, inviteUrl: this.inviteUrl(token) };
  }

  @RequirePlatform('platform.staff.manage')
  @Post(':id/invite')
  async resendInvite(@Staff() me: StaffContext, @Param('id') id: string) {
    const s = await this.get(id);
    if (s.status !== 'invited') throw conflict('not_invited', 'This person has already joined');
    await this.checkRoles(me, await this.rolesOf(s.id));
    const token = generateToken();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.staff_invite')
        .set({ revoked_at: new Date() })
        .where('staff_id', '=', s.id)
        .where('accepted_at', 'is', null)
        .where('revoked_at', 'is', null)
        .execute();
      await trx
        .insertInto('platform.staff_invite')
        .values({
          staff_id: s.id,
          token_hash: hashToken(token),
          invited_by: me.staffId,
          expires_at: this.inviteExpiry(),
        })
        .execute();
      await this.audit.record(
        me,
        { action: 'staff.invite_resent', target: { type: 'staff', id: s.id } },
        trx,
      );
    });
    return { inviteUrl: this.inviteUrl(token) };
  }

  /** Replaces the staff member's roles. You must hold every privileged permission in roles you add or remove. */
  @RequirePlatform('platform.staff.manage')
  @Post(':id/roles')
  @HttpCode(200)
  async setRoles(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    const s = await this.get(id);
    const next = [...new Set(parse(z.object({ roleIds }), body).roleIds)];
    const current = await this.rolesOf(s.id);
    const added = next.filter((r) => !current.includes(r));
    const removed = current.filter((r) => !next.includes(r));
    if (s.id === me.staffId && removed.length)
      throw new AppError(409, 'self_change', 'You cannot remove your own roles');
    await this.checkRoles(me, [...added, ...removed]);
    const superRole = await this.access.superAdminRoleId();
    if (removed.includes(superRole)) await this.assertNotLastSuperAdmin(s.id);
    await this.db.transaction().execute(async (trx) => {
      if (removed.length)
        await trx
          .deleteFrom('platform.staff_role')
          .where('staff_id', '=', s.id)
          .where('role_id', 'in', removed)
          .execute();
      if (added.length)
        await trx
          .insertInto('platform.staff_role')
          .values(added.map((r) => ({ staff_id: s.id, role_id: r, granted_by: me.staffId })))
          .execute();
      await this.audit.record(
        me,
        {
          action: 'staff.roles_changed',
          target: { type: 'staff', id: s.id },
          metadata: { added, removed },
        },
        trx,
      );
    });
    return { roleIds: next };
  }

  @RequirePlatform('platform.staff.manage')
  @Post(':id/disable')
  @HttpCode(200)
  async disable(@Staff() me: StaffContext, @Param('id') id: string) {
    const s = await this.get(id);
    if (s.id === me.staffId)
      throw new AppError(409, 'self_change', 'You cannot disable your own account');
    await this.checkRoles(me, await this.rolesOf(s.id));
    await this.assertNotLastSuperAdmin(s.id);
    await this.db
      .updateTable('platform.staff')
      .set({ status: 'disabled', updated_at: new Date() })
      .where('id', '=', s.id)
      .execute();
    await this.sessions.revokeAll(s.id);
    await this.audit.record(me, { action: 'staff.disabled', target: { type: 'staff', id: s.id } });
    return { status: 'disabled' };
  }

  @RequirePlatform('platform.staff.manage')
  @Post(':id/enable')
  @HttpCode(200)
  async enable(@Staff() me: StaffContext, @Param('id') id: string) {
    const s = await this.get(id);
    if (s.status !== 'disabled') throw conflict('not_disabled', 'This account is not disabled');
    await this.checkRoles(me, await this.rolesOf(s.id));
    const status = (await this.mfa.methods(s.id)).length ? 'active' : 'invited';
    await this.db
      .updateTable('platform.staff')
      .set({ status, updated_at: new Date() })
      .where('id', '=', s.id)
      .execute();
    await this.audit.record(me, { action: 'staff.enabled', target: { type: 'staff', id: s.id } });
    return { status };
  }

  /** Lost device: clears all second factors; the person sets one up at their next sign-in. */
  @RequirePlatform('platform.staff.manage')
  @Post(':id/reset-mfa')
  @HttpCode(200)
  async resetMfa(@Staff() me: StaffContext, @Param('id') id: string) {
    const s = await this.get(id);
    if (s.id === me.staffId)
      throw new AppError(
        409,
        'self_change',
        'Ask another administrator to reset your two-step verification',
      );
    await this.checkRoles(me, await this.rolesOf(s.id));
    await this.mfa.resetAll(s.id);
    await this.sessions.revokeAll(s.id);
    await this.audit.record(me, { action: 'staff.mfa_reset', target: { type: 'staff', id: s.id } });
    return { ok: true };
  }

  // ─── helpers ─────────────────────────────────────────────────────────────

  private inviteExpiry() {
    return new Date(Date.now() + this.env.STAFF_INVITE_TTL_DAYS * 86_400_000);
  }

  private inviteUrl(token: string) {
    return `${new URL('/invite', this.env.ADMIN_APP_URL).toString()}#token=${token}`;
  }

  private async get(id: string) {
    const s = await this.db
      .selectFrom('platform.staff')
      .select(['id', 'email', 'status'])
      .where('id', '=', parse(uuid, id))
      .executeTakeFirst();
    if (!s) throw notFound('Staff member');
    return s;
  }

  private async rolesOf(staffId: string): Promise<string[]> {
    return (
      await this.db
        .selectFrom('platform.staff_role')
        .select('role_id')
        .where('staff_id', '=', staffId)
        .execute()
    ).map((r) => r.role_id);
  }

  /** Every role must exist, and you must hold every privileged permission in them. */
  private async checkRoles(me: StaffContext, ids: readonly string[]) {
    if (!ids.length) return;
    const found = await this.db
      .selectFrom('platform.role')
      .select('id')
      .where('id', 'in', ids)
      .execute();
    if (found.length !== new Set(ids).size)
      throw new AppError(400, 'unknown_role', 'One of the roles does not exist');
    const perms = await this.access.rolePermissions(ids);
    this.access.assertCanConfer(me.permissions, [...perms.values()].flat());
  }

  /** Lockout guard: there is always at least one active Super Admin. */
  private async assertNotLastSuperAdmin(staffId: string) {
    const supers = await this.access.activeSuperAdmins();
    if (supers.length === 1 && supers[0] === staffId)
      throw new AppError(409, 'last_super_admin', 'This is the last active Super Admin');
  }
}
