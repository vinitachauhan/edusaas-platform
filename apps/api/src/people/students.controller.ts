import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { CANTEEN_ALLERGIES, CANTEEN_DIETS } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import {
  email,
  gender,
  isoDate,
  nextCounter,
  optText,
  phone,
  relationship,
  text,
  todayIn,
} from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { MembersService } from '../members/members.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { PeopleService } from './people.service';

const BLOOD = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'] as const;

const profileFields = {
  fullName: text(200),
  admissionNo: optText(40),
  rollNo: optText(20),
  dateOfBirth: isoDate.nullish(),
  gender: gender.nullish(),
  admittedOn: isoDate.nullish(),
  email: email.nullish(),
  phone: phone.nullish(),
  address: optText(500),
  bloodGroup: z.enum(BLOOD).nullish(),
  medicalNotes: optText(2000),
  /** Phase 14: checked at the canteen counter (ADR 0016 section 2). */
  allergies: z.array(z.enum(CANTEEN_ALLERGIES)).max(CANTEEN_ALLERGIES.length).optional(),
  diets: z.array(z.enum(CANTEEN_DIETS)).max(CANTEEN_DIETS.length).optional(),
};

export const guardianInput = z
  .object({
    fullName: text(200),
    phone: phone.nullish(),
    email: email.nullish(),
    occupation: optText(120),
    address: optText(500),
  })
  .refine((g) => g.phone || g.email, { message: 'Give a phone number or email', path: ['phone'] });

const createInput = z.object({
  ...profileFields,
  groupId: uuid,
  guardians: z
    .array(guardianInput.and(z.object({ relationship: relationship.default('guardian') })))
    .max(4)
    .default([]),
});

const columns = (b: Partial<z.infer<typeof createInput>>) => ({
  ...(b.fullName !== undefined ? { full_name: b.fullName } : {}),
  ...(b.admissionNo !== undefined ? { admission_no: b.admissionNo } : {}),
  ...(b.rollNo !== undefined ? { roll_no: b.rollNo } : {}),
  ...(b.dateOfBirth !== undefined ? { date_of_birth: b.dateOfBirth ?? null } : {}),
  ...(b.gender !== undefined ? { gender: b.gender ?? null } : {}),
  ...(b.admittedOn !== undefined ? { admitted_on: b.admittedOn ?? null } : {}),
  ...(b.email !== undefined ? { email: b.email ?? null } : {}),
  ...(b.phone !== undefined ? { phone: b.phone ?? null } : {}),
  ...(b.address !== undefined ? { address: b.address } : {}),
  ...(b.bloodGroup !== undefined ? { blood_group: b.bloodGroup ?? null } : {}),
  ...(b.medicalNotes !== undefined ? { medical_notes: b.medicalNotes } : {}),
  ...(b.allergies !== undefined ? { allergies: [...new Set(b.allergies)] } : {}),
  ...(b.diets !== undefined ? { diets: [...new Set(b.diets)] } : {}),
});

const duplicate = (e: unknown) => {
  if ((e as { code?: string }).code === '23505')
    throw conflict('duplicate', 'A student with this admission number already exists');
  throw e;
};

/**
 * Student records (ADR 0007 §4): profile, parents, siblings, yearly enrolment and
 * promotion. A record does not need an app account; "invite" creates one.
 */
@Controller('v1/students')
export class StudentsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly members: MembersService,
  ) {}

  @Get()
  @RequirePermission('students.view')
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        groupId: uuid.optional(),
        branchId: uuid.optional(),
        q: z.string().trim().max(100).optional(),
        status: z.enum(['active', 'left', 'graduated', 'transferred', 'all']).default('active'),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const vis = this.people.visibility(ctx, tree, 'students.view');
      let query = trx.selectFrom('app.student as s');
      if (!vis.all) {
        if (!vis.groupIds.length && !vis.studentIds.length) return { total: 0, students: [] };
        query = query.where((eb) =>
          eb.or([
            ...(vis.groupIds.length ? [eb('s.group_id', 'in', vis.groupIds)] : []),
            ...(vis.studentIds.length ? [eb('s.id', 'in', vis.studentIds)] : []),
          ]),
        );
      }
      if (f.groupId) query = query.where('s.group_id', 'in', tree.descendants(f.groupId));
      if (f.branchId) query = query.where('s.branch_id', '=', f.branchId);
      if (f.status !== 'all') query = query.where('s.status', '=', f.status);
      if (f.q) {
        const like = `%${f.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        query = query.where((eb) =>
          eb.or([
            eb(sql`lower(s.full_name)`, 'like', like),
            eb(sql`lower(s.admission_no)`, 'like', like),
          ]),
        );
      }
      const total = await query.select(sql<string>`count(*)`.as('n')).executeTakeFirstOrThrow();
      const rows = await query
        .select([
          's.id',
          's.full_name',
          's.admission_no',
          's.roll_no',
          's.group_id',
          's.branch_id',
          's.status',
          's.membership_id',
        ])
        .orderBy(sql`lower(s.full_name)`)
        .orderBy('s.id')
        .limit(f.limit)
        .offset(f.offset)
        .execute();
      return {
        total: Number(total.n),
        students: rows.map((r) => ({
          id: r.id,
          fullName: r.full_name,
          admissionNo: r.admission_no,
          rollNo: r.roll_no,
          groupId: r.group_id,
          group: tree.displayName(r.group_id),
          branchId: r.branch_id,
          status: r.status,
          hasAccount: !!r.membership_id,
        })),
      };
    });
  }

  @Post()
  @RequirePermission('students.manage')
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const b = parse(createInput, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const group = this.people.assertManageGroup(ctx, tree, b.groupId);
      if (b.guardians.length) this.authz.authorize(ctx, 'guardians.manage', tree.target(b.groupId));
      const today = todayIn(tenant.timezone);
      const admissionNo = b.admissionNo ?? String(await nextCounter(trx, 'admission_no'));
      const s = await trx
        .insertInto('app.student')
        .values({
          tenant_id: tenant.tenantId,
          branch_id: group.branch_id,
          group_id: b.groupId,
          ...columns(b),
          full_name: b.fullName,
          admission_no: admissionNo,
          admitted_on: b.admittedOn ?? today,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(duplicate);
      await this.people.enrolInCurrentYear(
        trx,
        tenant.tenantId,
        s.id,
        b.groupId,
        b.rollNo,
        b.admittedOn ?? today,
      );
      for (const [i, g] of b.guardians.entries())
        await this.people.attachGuardian(trx, tenant.tenantId, s.id, g, g.relationship, i === 0);
      await this.audit.record(
        trx,
        ctx,
        'student.created',
        { type: 'student', id: s.id },
        { groupId: b.groupId },
      );
      return { id: s.id, admissionNo };
    });
  }

  @Get(':studentId')
  @RequirePermission('students.view')
  async get(@Param('studentId') studentId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, studentId);
    return this.db.run(ctx, async (trx) => {
      const { student: s, target, tree } = await this.people.student(ctx, trx, id, 'students.view');
      const guardians = await trx
        .selectFrom('app.student_guardian as sg')
        .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
        .select([
          'g.id',
          'g.full_name',
          'g.phone',
          'g.email',
          'g.occupation',
          'g.membership_id',
          'sg.relationship',
          'sg.is_primary',
          'sg.emergency_contact',
        ])
        .where('sg.student_id', '=', id)
        .orderBy('sg.is_primary', 'desc')
        .execute();
      const enrolments = await trx
        .selectFrom('app.student_enrolment as e')
        .innerJoin('app.academic_year as y', 'y.id', 'e.academic_year_id')
        .select([
          'e.id',
          'e.academic_year_id',
          'y.name as year',
          'e.group_id',
          'e.roll_no',
          'e.status',
          'e.started_on',
          'e.ended_on',
        ])
        .where('e.student_id', '=', id)
        .orderBy('y.starts_on', 'desc')
        .execute();
      const documents = await trx
        .selectFrom('app.document')
        .select(['id', 'category', 'title', 'filename', 'content_type', 'size_bytes', 'created_at'])
        .where('student_id', '=', id)
        .where('deleted_at', 'is', null)
        .orderBy('created_at', 'desc')
        .execute();
      const certificates = await trx
        .selectFrom('app.issued_certificate')
        .select(['id', 'kind', 'serial', 'title', 'issued_at', 'revoked_at'])
        .where('student_id', '=', id)
        .orderBy('issued_at', 'desc')
        .execute();
      const siblings = await this.people.siblings(trx, id);
      if (s.medical_notes || s.allergies.length)
        await this.audit.record(trx, ctx, 'student.medical_viewed', { type: 'student', id });
      return {
        id: s.id,
        fullName: s.full_name,
        admissionNo: s.admission_no,
        rollNo: s.roll_no,
        branchId: s.branch_id,
        groupId: s.group_id,
        group: tree.displayName(s.group_id),
        status: s.status,
        dateOfBirth: s.date_of_birth,
        gender: s.gender,
        admittedOn: s.admitted_on,
        email: s.email,
        phone: s.phone,
        address: s.address,
        bloodGroup: s.blood_group,
        medicalNotes: s.medical_notes,
        allergies: s.allergies,
        diets: s.diets,
        leftOn: s.left_on,
        leavingReason: s.leaving_reason,
        hasAccount: !!s.membership_id,
        guardians: guardians.map((g) => ({
          id: g.id,
          fullName: g.full_name,
          phone: g.phone,
          email: g.email,
          occupation: g.occupation,
          relationship: g.relationship,
          isPrimary: g.is_primary,
          emergencyContact: g.emergency_contact,
          hasAccount: !!g.membership_id,
        })),
        siblings: siblings
          .filter((x) =>
            this.authz.can(ctx, 'students.view', { ...tree.target(x.group_id), studentId: x.id }),
          )
          .map((x) => ({
            id: x.id,
            fullName: x.full_name,
            group: tree.displayName(x.group_id),
            via: x.vias,
          })),
        enrolments: enrolments.map((e) => ({
          id: e.id,
          academicYearId: e.academic_year_id,
          year: e.year,
          groupId: e.group_id,
          group: tree.get(e.group_id) ? tree.displayName(e.group_id) : null,
          rollNo: e.roll_no,
          status: e.status,
          startedOn: e.started_on,
          endedOn: e.ended_on,
        })),
        documents: documents.map((d) => ({
          id: d.id,
          category: d.category,
          title: d.title,
          filename: d.filename,
          contentType: d.content_type,
          size: d.size_bytes,
          uploadedAt: d.created_at,
        })),
        certificates: certificates.map((c) => ({
          id: c.id,
          kind: c.kind,
          serial: c.serial,
          title: c.title,
          issuedAt: c.issued_at,
          revoked: !!c.revoked_at,
        })),
        can: {
          manage: this.authz.can(ctx, 'students.manage', target),
          guardians: this.authz.can(ctx, 'guardians.manage', target),
          issue: this.authz.can(ctx, 'documents.issue', target),
          invite: this.authz.holdsAnywhere(ctx, 'members.manage'),
          consent: this.authz.can(ctx, 'consent.manage', target),
        },
      };
    });
  }

  @Patch(':studentId')
  @RequirePermission('students.manage')
  async update(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const b = parse(
      z.object({
        ...Object.fromEntries(Object.entries(profileFields).map(([k, v]) => [k, v.optional()])),
        groupId: uuid.optional(),
        status: z.enum(['active', 'left', 'graduated', 'transferred']).optional(),
        leftOn: isoDate.nullish(),
        leavingReason: optText(500),
      }) as z.ZodType<
        Partial<z.infer<typeof createInput>> & {
          groupId?: string;
          status?: 'active' | 'left' | 'graduated' | 'transferred';
          leftOn?: string | null;
          leavingReason?: string | null;
        }
      >,
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const { student: s, tree } = await this.people.student(ctx, trx, id, 'students.manage');
      let branchId = s.branch_id;
      if (b.groupId && b.groupId !== s.group_id) {
        const g = this.people.assertManageGroup(ctx, tree, b.groupId);
        branchId = g.branch_id;
        // The current year's enrolment follows a mid-year move.
        await trx
          .updateTable('app.student_enrolment')
          .set({ group_id: b.groupId })
          .where('student_id', '=', id)
          .where('status', '=', 'active')
          .where(
            'academic_year_id',
            'in',
            trx.selectFrom('app.academic_year').select('id').where('is_current', '=', true),
          )
          .execute();
      }
      if (b.status && b.status !== 'active' && b.status !== s.status && !b.leftOn && !s.left_on)
        b.leftOn = todayIn(requireTenant(ctx).timezone);
      await trx
        .updateTable('app.student')
        .set({
          ...columns(b),
          ...(b.groupId ? { group_id: b.groupId, branch_id: branchId } : {}),
          ...(b.status ? { status: b.status } : {}),
          ...(b.leftOn !== undefined ? { left_on: b.leftOn ?? null } : {}),
          ...(b.leavingReason !== undefined ? { leaving_reason: b.leavingReason ?? null } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute()
        .catch(duplicate);
      await this.audit.record(
        trx,
        ctx,
        'student.updated',
        { type: 'student', id },
        {
          // Field names only: values (medical notes, contact details) stay out of the audit log.
          fields: Object.keys(b),
          ...(b.groupId && b.groupId !== s.group_id
            ? { fromGroup: s.group_id, toGroup: b.groupId }
            : {}),
        },
      );
      return { id };
    });
  }

  // ---------------------------------------------------------------- parents and siblings

  @Post(':studentId/guardians')
  @RequirePermission('guardians.manage')
  async addGuardian(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const b = parse(
      z.object({
        guardianId: uuid.optional(),
        guardian: guardianInput.optional(),
        relationship: relationship.default('guardian'),
        isPrimary: z.boolean().default(false),
        emergencyContact: z.boolean().default(true),
      }),
      body,
    );
    if (!b.guardianId === !b.guardian)
      throw badRequest('invalid_guardian', 'Give either an existing parent or a new one');
    return this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, 'guardians.manage');
      let guardianId = b.guardianId;
      if (guardianId) {
        const g = await trx
          .selectFrom('app.guardian')
          .select('id')
          .where('id', '=', guardianId)
          .executeTakeFirst();
        if (!g) throw notFound('Parent');
        await this.people.linkGuardian(
          trx,
          requireTenant(ctx).tenantId,
          id,
          guardianId,
          b.relationship,
          b.isPrimary,
          b.emergencyContact,
        );
      } else {
        guardianId = await this.people.attachGuardian(
          trx,
          requireTenant(ctx).tenantId,
          id,
          b.guardian!,
          b.relationship,
          b.isPrimary,
          b.emergencyContact,
        );
      }
      await this.audit.record(trx, ctx, 'guardian.linked', { type: 'student', id }, { guardianId });
      return { guardianId };
    });
  }

  @Delete(':studentId/guardians/:guardianId')
  @HttpCode(204)
  @RequirePermission('guardians.manage')
  async removeGuardian(
    @Param('studentId') studentId: string,
    @Param('guardianId') guardianId: string,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const gid = parse(uuid, guardianId);
    await this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, 'guardians.manage');
      const r = await trx
        .deleteFrom('app.student_guardian')
        .where('student_id', '=', id)
        .where('guardian_id', '=', gid)
        .executeTakeFirst();
      if (!r.numDeletedRows) throw notFound('Parent link');
      await this.people.unlinkGuardianAccount(trx, gid, id);
      await this.audit.record(
        trx,
        ctx,
        'guardian.unlinked',
        { type: 'student', id },
        { guardianId: gid },
      );
    });
  }

  @Post(':studentId/siblings')
  @RequirePermission('students.manage')
  async addSibling(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const { siblingId } = parse(z.object({ siblingId: uuid }), body);
    if (siblingId === id)
      throw badRequest('invalid_sibling', 'A student cannot be their own sibling');
    return this.db.run(ctx, async (trx) => {
      const { tree } = await this.people.student(ctx, trx, id, 'students.manage');
      await this.people.student(ctx, trx, siblingId, 'students.view', tree);
      const [a, b] = id < siblingId ? [id, siblingId] : [siblingId, id];
      await trx
        .insertInto('app.sibling_link')
        .values({ tenant_id: requireTenant(ctx).tenantId, student_id: a, sibling_id: b })
        .onConflict((oc) => oc.doNothing())
        .execute();
      await this.audit.record(trx, ctx, 'sibling.linked', { type: 'student', id }, { siblingId });
      return { ok: true };
    });
  }

  @Delete(':studentId/siblings/:siblingId')
  @HttpCode(204)
  @RequirePermission('students.manage')
  async removeSibling(
    @Param('studentId') studentId: string,
    @Param('siblingId') siblingId: string,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const other = parse(uuid, siblingId);
    await this.db.run(ctx, async (trx) => {
      await this.people.student(ctx, trx, id, 'students.manage');
      const [a, b] = id < other ? [id, other] : [other, id];
      await trx
        .deleteFrom('app.sibling_link')
        .where('student_id', '=', a)
        .where('sibling_id', '=', b)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'sibling.unlinked',
        { type: 'student', id },
        { siblingId: other },
      );
    });
  }

  // ---------------------------------------------------------------- app account

  /** Gives the student their own app account (Student role, self scope). */
  @Post(':studentId/invite')
  @RequirePermission('members.manage')
  async invite(
    @Param('studentId') studentId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    const b = parse(
      z.object({ identifier: z.string().trim().min(3).max(254).optional() }),
      body ?? {},
    );
    const prep = await this.db.run(ctx, async (trx) => {
      const { student: s } = await this.people.student(ctx, trx, id, 'students.manage');
      if (s.membership_id)
        throw conflict('already_invited', 'This student already has an app account');
      const role = await this.people.templateRole(trx, 'student');
      return { s, role };
    });
    const identifier = b.identifier ?? prep.s.email ?? prep.s.phone;
    if (!identifier)
      throw badRequest('no_contact', 'Give an email or phone number to send the invitation to');
    return this.members.invite(
      ctx,
      {
        identifier,
        displayName: prep.s.full_name,
        assignments: [{ roleId: prep.role.id, scope: { type: 'self' } }],
      },
      async (trx, membershipId) => {
        const taken = await trx
          .selectFrom('app.student')
          .select('id')
          .where('membership_id', '=', membershipId)
          .executeTakeFirst();
        if (taken && taken.id !== id)
          throw conflict('account_in_use', 'This account already belongs to another student');
        await trx
          .updateTable('app.student')
          .set({ membership_id: membershipId, updated_at: new Date() })
          .where('id', '=', id)
          .execute();
        await this.audit.record(
          trx,
          ctx,
          'student.invited',
          { type: 'student', id },
          { membershipId },
        );
      },
      { ignoreExisting: true },
    );
  }

  // ---------------------------------------------------------------- promotion

  /**
   * Year-end promotion (ADR 0007 §4): each student's enrolment in the old year closes
   * with an outcome; promoted and repeating students get a new enrolment and move group.
   */
  @Post('promote')
  @RequirePermission('students.manage')
  async promote(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const b = parse(
      z.object({
        fromAcademicYearId: uuid,
        toAcademicYearId: uuid,
        toGroupId: uuid.optional(),
        students: z
          .array(
            z.object({
              studentId: uuid,
              outcome: z.enum(['promoted', 'repeated', 'left', 'graduated']),
              toGroupId: uuid.optional(),
              rollNo: optText(20),
            }),
          )
          .min(1)
          .max(2000),
      }),
      body,
    );
    if (b.fromAcademicYearId === b.toAcademicYearId)
      throw badRequest('same_year', 'Promote into a different academic year');
    return this.db.run(ctx, async (trx) => {
      const years = await trx
        .selectFrom('app.academic_year')
        .select(['id', 'starts_on', 'ends_on'])
        .where('id', 'in', [b.fromAcademicYearId, b.toAcademicYearId])
        .execute();
      const from = years.find((y) => y.id === b.fromAcademicYearId);
      const to = years.find((y) => y.id === b.toAcademicYearId);
      if (!from || !to) throw notFound('Academic year');
      if (to.starts_on < from.ends_on)
        throw badRequest('year_order', 'The new year must start after the old one ends');
      const tree = await this.people.tree(ctx, trx);
      const counts = { promoted: 0, repeated: 0, left: 0, graduated: 0 };
      for (const item of b.students) {
        const { student: s } = await this.people.student(
          ctx,
          trx,
          item.studentId,
          'students.manage',
          tree,
        );
        const current = await trx
          .selectFrom('app.student_enrolment')
          .select(['id', 'group_id', 'status'])
          .where('student_id', '=', s.id)
          .where('academic_year_id', '=', b.fromAcademicYearId)
          .executeTakeFirst();
        const already = await trx
          .selectFrom('app.student_enrolment')
          .select('id')
          .where('student_id', '=', s.id)
          .where('academic_year_id', '=', b.toAcademicYearId)
          .executeTakeFirst();
        if (already)
          throw conflict('already_promoted', `${s.full_name} is already enrolled in the new year`);
        const fromGroup = current?.group_id ?? s.group_id;
        if (current) {
          await trx
            .updateTable('app.student_enrolment')
            .set({ status: item.outcome, ended_on: from.ends_on })
            .where('id', '=', current.id)
            .execute();
        } else {
          // No enrolment recorded for the old year (records from before Phase 5): write it now.
          await trx
            .insertInto('app.student_enrolment')
            .values({
              tenant_id: tenant.tenantId,
              student_id: s.id,
              academic_year_id: b.fromAcademicYearId,
              group_id: fromGroup,
              roll_no: s.roll_no,
              status: item.outcome,
              started_on: from.starts_on,
              ended_on: from.ends_on,
            })
            .execute();
        }
        if (item.outcome === 'promoted' || item.outcome === 'repeated') {
          const target =
            item.outcome === 'repeated'
              ? (item.toGroupId ?? fromGroup)
              : (item.toGroupId ?? b.toGroupId);
          if (!target)
            throw badRequest('missing_group', `Which group does ${s.full_name} move to?`);
          const g = this.people.assertManageGroup(ctx, tree, target);
          await trx
            .insertInto('app.student_enrolment')
            .values({
              tenant_id: tenant.tenantId,
              student_id: s.id,
              academic_year_id: b.toAcademicYearId,
              group_id: target,
              roll_no: item.rollNo ?? null,
              started_on: to.starts_on,
            })
            .execute();
          await trx
            .updateTable('app.student')
            .set({
              group_id: target,
              branch_id: g.branch_id,
              roll_no: item.rollNo ?? null,
              updated_at: new Date(),
            })
            .where('id', '=', s.id)
            .execute();
        } else {
          await trx
            .updateTable('app.student')
            .set({ status: item.outcome, left_on: from.ends_on, updated_at: new Date() })
            .where('id', '=', s.id)
            .execute();
        }
        counts[item.outcome]++;
      }
      await this.audit.record(trx, ctx, 'students.promoted', null, {
        fromAcademicYearId: b.fromAcademicYearId,
        toAcademicYearId: b.toAcademicYearId,
        ...counts,
      });
      return counts;
    });
  }
}
