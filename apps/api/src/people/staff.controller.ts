import { Body, Controller, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { scopeInput } from '../authz/scope-input';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { email, gender, isoDate, optText, phone, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { MembersService } from '../members/members.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { PeopleService } from './people.service';

const fields = {
  fullName: text(200),
  employeeNo: optText(40),
  designation: optText(120),
  departmentId: uuid.nullish(),
  email: email.nullish(),
  phone: phone.nullish(),
  dateOfBirth: isoDate.nullish(),
  gender: gender.nullish(),
  joinedOn: isoDate.nullish(),
  qualifications: optText(2000),
  address: optText(500),
};

type Fields = Partial<{ [K in keyof typeof fields]: z.infer<(typeof fields)[K]> }>;

const columns = (b: Fields) => ({
  ...(b.fullName !== undefined ? { full_name: b.fullName } : {}),
  ...(b.employeeNo !== undefined ? { employee_no: b.employeeNo } : {}),
  ...(b.designation !== undefined ? { designation: b.designation } : {}),
  ...(b.departmentId !== undefined ? { department_id: b.departmentId ?? null } : {}),
  ...(b.email !== undefined ? { email: b.email ?? null } : {}),
  ...(b.phone !== undefined ? { phone: b.phone ?? null } : {}),
  ...(b.dateOfBirth !== undefined ? { date_of_birth: b.dateOfBirth ?? null } : {}),
  ...(b.gender !== undefined ? { gender: b.gender ?? null } : {}),
  ...(b.joinedOn !== undefined ? { joined_on: b.joinedOn ?? null } : {}),
  ...(b.qualifications !== undefined ? { qualifications: b.qualifications } : {}),
  ...(b.address !== undefined ? { address: b.address } : {}),
});

const duplicate = (e: unknown) => {
  if ((e as { code?: string }).code === '23505')
    throw conflict(
      'duplicate',
      'A staff member with this employee number or account already exists',
    );
  throw e;
};

const targetOf = (s: { branch_id: string; department_id: string | null }): Target => ({
  branchId: s.branch_id,
  departmentIds: s.department_id ? [s.department_id] : [],
});

/**
 * Staff records (ADR 0007 §4): qualifications, subjects, documents. Assigned sections
 * come from the person's role assignments, so they are never kept twice.
 */
@Controller('v1/staff')
export class StaffController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly members: MembersService,
  ) {}

  @Get()
  @RequirePermission('staff.view')
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        branchId: uuid.optional(),
        q: z.string().trim().max(100).optional(),
        status: z.enum(['active', 'left', 'all']).default('active'),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.staff as s')
        .leftJoin('app.department as d', 'd.id', 's.department_id')
        .select([
          's.id',
          's.full_name',
          's.employee_no',
          's.designation',
          's.branch_id',
          's.department_id',
          'd.name as department',
          's.status',
          's.membership_id',
          's.email',
          's.phone',
        ])
        .orderBy(sql`lower(s.full_name)`)
        .limit(2000);
      if (f.branchId) query = query.where('s.branch_id', '=', f.branchId);
      if (f.status !== 'all') query = query.where('s.status', '=', f.status);
      if (f.q) {
        const like = `%${f.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        query = query.where((eb) =>
          eb.or([
            eb(sql`lower(s.full_name)`, 'like', like),
            eb(sql`lower(s.employee_no)`, 'like', like),
          ]),
        );
      }
      const rows = await query.execute();
      return rows
        .filter((s) => this.authz.can(ctx, 'staff.view', targetOf(s)))
        .map((s) => ({
          id: s.id,
          fullName: s.full_name,
          employeeNo: s.employee_no,
          designation: s.designation,
          branchId: s.branch_id,
          departmentId: s.department_id,
          department: s.department,
          status: s.status,
          email: s.email,
          phone: s.phone,
          hasAccount: !!s.membership_id,
          membershipId: s.membership_id,
        }));
    });
  }

  @Post()
  @RequirePermission('staff.manage')
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ ...fields, branchId: uuid, subjectIds: z.array(uuid).max(50).default([]) }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const branch = await trx
        .selectFrom('app.branch')
        .select('id')
        .where('id', '=', b.branchId)
        .executeTakeFirst();
      if (!branch) throw notFound('Branch');
      await this.departmentIn(trx, b.departmentId, b.branchId);
      this.authz.authorize(
        ctx,
        'staff.manage',
        targetOf({ branch_id: b.branchId, department_id: b.departmentId ?? null }),
      );
      const row = await trx
        .insertInto('app.staff')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          ...columns(b),
          full_name: b.fullName,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(duplicate);
      await this.setSubjectsIn(trx, requireTenant(ctx).tenantId, row.id, b.subjectIds);
      await this.audit.record(trx, ctx, 'staff.created', { type: 'staff', id: row.id });
      return row;
    });
  }

  @Get(':staffId')
  @RequirePermission('staff.view')
  async get(@Param('staffId') staffId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, staffId);
    return this.db.run(ctx, async (trx) => {
      const s = await this.load(ctx, trx, id, 'staff.view');
      const subjects = await trx
        .selectFrom('app.staff_subject as ss')
        .innerJoin('app.subject as sub', 'sub.id', 'ss.subject_id')
        .select(['sub.id', 'sub.name', 'sub.code'])
        .where('ss.staff_id', '=', id)
        .orderBy('sub.name')
        .execute();
      const tree = await this.people.tree(ctx, trx);
      const assignments = s.membership_id
        ? await trx
            .selectFrom('app.role_assignment as ra')
            .innerJoin('app.role as r', 'r.id', 'ra.role_id')
            .leftJoin('app.subject as sub', 'sub.id', 'ra.subject_id')
            .select([
              'ra.id',
              'r.name as role',
              'ra.scope_type',
              'ra.group_id',
              'sub.name as subject',
            ])
            .where('ra.membership_id', '=', s.membership_id)
            .execute()
        : [];
      const documents = await trx
        .selectFrom('app.document')
        .select([
          'id',
          'category',
          'title',
          'filename',
          'content_type',
          'size_bytes',
          'expires_on',
          'created_at',
        ])
        .where('staff_id', '=', id)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute();
      return {
        id: s.id,
        fullName: s.full_name,
        employeeNo: s.employee_no,
        designation: s.designation,
        branchId: s.branch_id,
        departmentId: s.department_id,
        email: s.email,
        phone: s.phone,
        dateOfBirth: s.date_of_birth,
        gender: s.gender,
        joinedOn: s.joined_on,
        qualifications: s.qualifications,
        address: s.address,
        status: s.status,
        leftOn: s.left_on,
        hasAccount: !!s.membership_id,
        subjects,
        assignedGroups: assignments
          .filter((a) => a.group_id && tree.get(a.group_id))
          .map((a) => ({
            role: a.role,
            groupId: a.group_id,
            group: tree.displayName(a.group_id!),
            subject: a.subject,
          })),
        roles: [...new Set(assignments.map((a) => a.role))],
        documents: documents.map((d) => ({
          id: d.id,
          category: d.category,
          title: d.title,
          filename: d.filename,
          contentType: d.content_type,
          size: d.size_bytes,
          expiresOn: d.expires_on,
          uploadedAt: d.created_at,
        })),
        can: {
          manage: this.authz.can(ctx, 'staff.manage', targetOf(s)),
          invite: this.authz.holdsAnywhere(ctx, 'members.manage'),
        },
      };
    });
  }

  @Patch(':staffId')
  @RequirePermission('staff.manage')
  async update(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const b = parse(
      z.object({
        ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])),
        status: z.enum(['active', 'left']).optional(),
        leftOn: isoDate.nullish(),
      }) as z.ZodType<Fields & { status?: 'active' | 'left'; leftOn?: string | null }>,
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const s = await this.load(ctx, trx, id, 'staff.manage');
      if (b.departmentId) await this.departmentIn(trx, b.departmentId, s.branch_id);
      await trx
        .updateTable('app.staff')
        .set({
          ...columns(b),
          ...(b.status ? { status: b.status } : {}),
          ...(b.leftOn !== undefined ? { left_on: b.leftOn ?? null } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute()
        .catch(duplicate);
      await this.audit.record(
        trx,
        ctx,
        'staff.updated',
        { type: 'staff', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  @Put(':staffId/subjects')
  @RequirePermission('staff.manage')
  async setSubjects(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const { subjectIds } = parse(z.object({ subjectIds: z.array(uuid).max(50) }), body);
    return this.db.run(ctx, async (trx) => {
      await this.load(ctx, trx, id, 'staff.manage');
      await trx.deleteFrom('app.staff_subject').where('staff_id', '=', id).execute();
      await this.setSubjectsIn(trx, requireTenant(ctx).tenantId, id, subjectIds);
      await this.audit.record(
        trx,
        ctx,
        'staff.subjects_set',
        { type: 'staff', id },
        { count: subjectIds.length },
      );
      return { id };
    });
  }

  /** Invites the staff member to the app with a role and scope the inviter chooses. */
  @Post(':staffId/invite')
  @RequirePermission('members.manage')
  async invite(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const b = parse(
      z.object({
        roleId: uuid,
        scope: scopeInput,
        identifier: z.string().trim().min(3).max(254).optional(),
      }),
      body,
    );
    const s = await this.db.run(ctx, async (trx) => {
      const row = await this.load(ctx, trx, id, 'staff.manage');
      if (row.membership_id)
        throw conflict('already_invited', 'This staff member already has an app account');
      return row;
    });
    const identifier = b.identifier ?? s.email ?? s.phone;
    if (!identifier)
      throw badRequest('no_contact', 'Give an email or phone number to send the invitation to');
    return this.members.invite(
      ctx,
      { identifier, displayName: s.full_name, assignments: [{ roleId: b.roleId, scope: b.scope }] },
      async (trx, membershipId) => {
        await trx
          .updateTable('app.staff')
          .set({ membership_id: membershipId, updated_at: new Date() })
          .where('id', '=', id)
          .execute()
          .catch(duplicate);
        await this.audit.record(trx, ctx, 'staff.invited', { type: 'staff', id }, { membershipId });
      },
    );
  }

  private async load(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const s = await trx.selectFrom('app.staff').selectAll().where('id', '=', id).executeTakeFirst();
    if (!s) throw notFound('Staff member');
    this.authz.authorize(ctx, permission, targetOf(s));
    return s;
  }

  private async departmentIn(
    trx: TenantTrx,
    departmentId: string | null | undefined,
    branchId: string,
  ) {
    if (!departmentId) return;
    const d = await trx
      .selectFrom('app.department')
      .select('branch_id')
      .where('id', '=', departmentId)
      .executeTakeFirst();
    if (!d || d.branch_id !== branchId)
      throw badRequest('invalid_department', 'The department is not in this branch');
  }

  private async setSubjectsIn(
    trx: TenantTrx,
    tenantId: string,
    staffId: string,
    subjectIds: string[],
  ) {
    const ids = [...new Set(subjectIds)];
    if (!ids.length) return;
    const found = await trx.selectFrom('app.subject').select('id').where('id', 'in', ids).execute();
    if (found.length !== ids.length) throw badRequest('invalid_subject', 'A subject was not found');
    await trx
      .insertInto('app.staff_subject')
      .values(ids.map((subject_id) => ({ tenant_id: tenantId, staff_id: staffId, subject_id })))
      .execute();
  }
}
