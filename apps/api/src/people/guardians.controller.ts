import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, type RequestContext } from '../common/request-context';
import { email, optText, phone, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { MembersService } from '../members/members.service';
import type { GroupTree } from '../org/group-tree';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { PeopleService } from './people.service';

/**
 * Parent and guardian records (ADR 0007 §4). Access follows their children: you may
 * see or edit a parent if you may do so for at least one of their linked students.
 */
@Controller('v1/guardians')
export class GuardiansController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly members: MembersService,
  ) {}

  /** Search, to link an existing parent to another child (siblings share one record). */
  @Get()
  @RequirePermission('guardians.manage')
  async search(@Query('q') q: string | undefined, @Ctx() ctx: RequestContext) {
    const term = parse(z.string().trim().min(2).max(100), q ?? '');
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const like = `%${term.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const rows = await trx
        .selectFrom('app.guardian as g')
        .select(['g.id', 'g.full_name', 'g.phone', 'g.email', 'g.membership_id'])
        .where((eb) =>
          eb.or([
            eb(sql`lower(g.full_name)`, 'like', like),
            eb(sql`lower(g.email)`, 'like', like),
            eb('g.phone', 'like', like),
          ]),
        )
        .orderBy('g.full_name')
        .limit(50)
        .execute();
      const links = rows.length
        ? await trx
            .selectFrom('app.student_guardian as sg')
            .innerJoin('app.student as s', 's.id', 'sg.student_id')
            .select(['sg.guardian_id', 's.id', 's.full_name', 's.group_id'])
            .where(
              'sg.guardian_id',
              'in',
              rows.map((r) => r.id),
            )
            .execute()
        : [];
      const tenantWide = this.authz.can(ctx, 'guardians.manage', {});
      return (
        rows
          .map((r) => {
            const kids = links.filter((l) => l.guardian_id === r.id);
            return { r, kids };
          })
          // Parents with no children yet are visible only to whole-organisation managers.
          .filter(({ kids }) =>
            kids.length
              ? kids.some((k) => this.reach(ctx, tree, 'guardians.manage', k))
              : tenantWide,
          )
          .map(({ r, kids }) => ({
            id: r.id,
            fullName: r.full_name,
            phone: r.phone,
            email: r.email,
            hasAccount: !!r.membership_id,
            children: kids
              .filter((k) => this.reach(ctx, tree, 'students.view', k))
              .map((k) => ({
                id: k.id,
                fullName: k.full_name,
                group: tree.displayName(k.group_id),
              })),
          }))
      );
    });
  }

  @Get(':guardianId')
  @RequirePermission('students.view')
  async get(@Param('guardianId') guardianId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, guardianId);
    return this.db.run(ctx, async (trx) => {
      const { g, kids, tree } = await this.load(ctx, trx, id, 'students.view');
      return {
        id: g.id,
        fullName: g.full_name,
        phone: g.phone,
        email: g.email,
        occupation: g.occupation,
        address: g.address,
        hasAccount: !!g.membership_id,
        children: kids
          .filter((k) => this.reach(ctx, tree, 'students.view', k))
          .map((k) => ({
            id: k.id,
            fullName: k.full_name,
            group: tree.displayName(k.group_id),
            relationship: k.relationship,
            isPrimary: k.is_primary,
          })),
        can: {
          manage: kids.some((k) => this.reach(ctx, tree, 'guardians.manage', k)),
          invite: this.authz.holdsAnywhere(ctx, 'members.manage'),
        },
      };
    });
  }

  @Patch(':guardianId')
  @RequirePermission('guardians.manage')
  async update(
    @Param('guardianId') guardianId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, guardianId);
    const b = parse(
      z.object({
        fullName: text(200).optional(),
        phone: phone.nullish(),
        email: email.nullish(),
        occupation: optText(120),
        address: optText(500),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const { g } = await this.load(ctx, trx, id, 'guardians.manage');
      const nextPhone = b.phone !== undefined ? b.phone : g.phone;
      const nextEmail = b.email !== undefined ? b.email : g.email;
      if (!nextPhone && !nextEmail)
        throw badRequest('no_contact', 'Keep a phone number or email for the parent');
      await trx
        .updateTable('app.guardian')
        .set({
          ...(b.fullName ? { full_name: b.fullName } : {}),
          ...(b.phone !== undefined ? { phone: b.phone ?? null } : {}),
          ...(b.email !== undefined ? { email: b.email ?? null } : {}),
          ...(b.occupation !== undefined ? { occupation: b.occupation } : {}),
          ...(b.address !== undefined ? { address: b.address } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'guardian.updated',
        { type: 'guardian', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  /** Gives the parent an app account (Parent role, linked children scope) and links their children. */
  @Post(':guardianId/invite')
  @RequirePermission('members.manage')
  async invite(
    @Param('guardianId') guardianId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, guardianId);
    const b = parse(
      z.object({ identifier: z.string().trim().min(3).max(254).optional() }),
      body ?? {},
    );
    const prep = await this.db.run(ctx, async (trx) => {
      const { g, kids } = await this.load(ctx, trx, id, 'guardians.manage');
      if (g.membership_id)
        throw conflict('already_invited', 'This parent already has an app account');
      if (!kids.length) throw badRequest('no_children', 'Link the parent to a student first');
      return { g, role: await this.people.templateRole(trx, 'parent') };
    });
    const identifier = b.identifier ?? prep.g.phone ?? prep.g.email;
    if (!identifier)
      throw badRequest('no_contact', 'Give an email or phone number to send the invitation to');
    return this.members.invite(
      ctx,
      {
        identifier,
        displayName: prep.g.full_name,
        assignments: [{ roleId: prep.role.id, scope: { type: 'linked_children' } }],
      },
      async (trx, membershipId) => {
        const taken = await trx
          .selectFrom('app.guardian')
          .select('id')
          .where('membership_id', '=', membershipId)
          .executeTakeFirst();
        if (taken && taken.id !== id)
          throw conflict('account_in_use', 'This account already belongs to another parent record');
        await trx
          .updateTable('app.guardian')
          .set({ membership_id: membershipId, updated_at: new Date() })
          .where('id', '=', id)
          .execute();
        await this.people.syncGuardianLinks(trx, id);
        await this.audit.record(
          trx,
          ctx,
          'guardian.invited',
          { type: 'guardian', id },
          { membershipId },
        );
      },
      { ignoreExisting: true },
    );
  }

  private reach(
    ctx: RequestContext,
    tree: GroupTree,
    permission: string,
    k: { id: string; group_id: string },
  ) {
    return this.authz.can(ctx, permission, { ...tree.target(k.group_id), studentId: k.id });
  }

  private async load(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const g = await trx
      .selectFrom('app.guardian')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!g) throw notFound('Parent');
    const tree = await this.people.tree(ctx, trx);
    const kids = await trx
      .selectFrom('app.student_guardian as sg')
      .innerJoin('app.student as s', 's.id', 'sg.student_id')
      .select(['s.id', 's.full_name', 's.group_id', 'sg.relationship', 'sg.is_primary'])
      .where('sg.guardian_id', '=', id)
      .execute();
    const allowed = kids.length
      ? kids.some((k) => this.reach(ctx, tree, permission, k))
      : this.authz.can(ctx, permission, {});
    if (!allowed) {
      // Out of reach looks the same as missing, unless the caller can see any of the children.
      if (!kids.some((k) => this.reach(ctx, tree, 'students.view', k))) throw notFound('Parent');
      throw forbidden();
    }
    return { g, kids, tree };
  }
}
