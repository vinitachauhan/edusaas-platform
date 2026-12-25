import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { AdmissionStage } from '@edusaas/db';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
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
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

export const STAGES = [
  'enquiry',
  'visit',
  'test',
  'offer',
  'admitted',
  'rejected',
  'withdrawn',
] as const;

/** Allowed moves (ADR 0007 §7). Admitted is final; rejected and withdrawn can be reopened. */
export const TRANSITIONS: Record<AdmissionStage, readonly AdmissionStage[]> = {
  enquiry: ['visit', 'test', 'offer', 'rejected', 'withdrawn'],
  visit: ['test', 'offer', 'rejected', 'withdrawn'],
  test: ['offer', 'rejected', 'withdrawn'],
  offer: ['admitted', 'rejected', 'withdrawn'],
  admitted: [],
  rejected: ['enquiry'],
  withdrawn: ['enquiry'],
};

const details = {
  academicYearId: uuid.nullish(),
  groupId: uuid.nullish(),
  childName: text(200),
  dateOfBirth: isoDate.nullish(),
  gender: gender.nullish(),
  guardianName: text(200),
  guardianPhone: phone.nullish(),
  guardianEmail: email.nullish(),
  relationship: relationship.optional(),
  source: z.enum(['walk_in', 'phone', 'website', 'referral', 'event', 'other']).optional(),
  assignedToMembershipId: uuid.nullish(),
  visitAt: z.iso.datetime({ offset: true }).nullish(),
  testAt: z.iso.datetime({ offset: true }).nullish(),
  testScore: z.number().min(0).max(9999).nullish(),
  offerExpiresOn: isoDate.nullish(),
  notes: optText(4000),
};
type Details = Partial<{ [K in keyof typeof details]: z.infer<(typeof details)[K]> }>;

const columns = (b: Details) => ({
  ...(b.academicYearId !== undefined ? { academic_year_id: b.academicYearId ?? null } : {}),
  ...(b.groupId !== undefined ? { group_id: b.groupId ?? null } : {}),
  ...(b.childName !== undefined ? { child_name: b.childName } : {}),
  ...(b.dateOfBirth !== undefined ? { date_of_birth: b.dateOfBirth ?? null } : {}),
  ...(b.gender !== undefined ? { gender: b.gender ?? null } : {}),
  ...(b.guardianName !== undefined ? { guardian_name: b.guardianName } : {}),
  ...(b.guardianPhone !== undefined ? { guardian_phone: b.guardianPhone ?? null } : {}),
  ...(b.guardianEmail !== undefined ? { guardian_email: b.guardianEmail ?? null } : {}),
  ...(b.relationship !== undefined ? { relationship: b.relationship } : {}),
  ...(b.source !== undefined ? { source: b.source } : {}),
  ...(b.assignedToMembershipId !== undefined
    ? { assigned_to_membership_id: b.assignedToMembershipId ?? null }
    : {}),
  ...(b.visitAt !== undefined ? { visit_at: b.visitAt ? new Date(b.visitAt) : null } : {}),
  ...(b.testAt !== undefined ? { test_at: b.testAt ? new Date(b.testAt) : null } : {}),
  ...(b.testScore !== undefined ? { test_score: b.testScore ?? null } : {}),
  ...(b.offerExpiresOn !== undefined ? { offer_expires_on: b.offerExpiresOn ?? null } : {}),
  ...(b.notes !== undefined ? { notes: b.notes } : {}),
});

/** Enquiry > visit > test > offer > admitted (ADR 0007 §7). Admitting creates the student. */
@Controller('v1/admissions')
export class AdmissionsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
  ) {}

  @Get()
  @RequirePermission('admissions.view')
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        stage: z.enum(STAGES).optional(),
        branchId: uuid.optional(),
        q: z.string().trim().max(100).optional(),
      }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const branches = (await trx.selectFrom('app.branch').select('id').execute())
        .map((b) => b.id)
        .filter((id) => this.authz.can(ctx, 'admissions.view', { branchId: id }));
      if (!branches.length) return { counts: {}, enquiries: [] };
      let base = trx
        .selectFrom('app.admission_enquiry')
        .where('branch_id', 'in', f.branchId ? branches.filter((b) => b === f.branchId) : branches);
      if (f.q) {
        const like = `%${f.q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        base = base.where((eb) =>
          eb.or([
            eb(sql`lower(child_name)`, 'like', like),
            eb(sql`lower(guardian_name)`, 'like', like),
            eb('guardian_phone', 'like', like),
            eb(sql`number::text`, '=', f.q!),
          ]),
        );
      }
      const counts = await base
        .select(['stage', sql<string>`count(*)`.as('n')])
        .groupBy('stage')
        .execute();
      let rows = base
        .select([
          'id',
          'number',
          'branch_id',
          'group_id',
          'child_name',
          'guardian_name',
          'guardian_phone',
          'source',
          'stage',
          'visit_at',
          'test_at',
          'offer_expires_on',
          'updated_at',
        ])
        .orderBy('updated_at', 'desc')
        .limit(500);
      if (f.stage) rows = rows.where('stage', '=', f.stage);
      return {
        counts: Object.fromEntries(counts.map((c) => [c.stage, Number(c.n)])),
        enquiries: (await rows.execute()).map((e) => ({
          id: e.id,
          number: Number(e.number),
          branchId: e.branch_id,
          group: e.group_id && tree.get(e.group_id) ? tree.displayName(e.group_id) : null,
          childName: e.child_name,
          guardianName: e.guardian_name,
          guardianPhone: e.guardian_phone,
          source: e.source,
          stage: e.stage,
          visitAt: e.visit_at,
          testAt: e.test_at,
          offerExpiresOn: e.offer_expires_on,
          updatedAt: e.updated_at,
        })),
      };
    });
  }

  @Post()
  @RequirePermission('admissions.manage')
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tenant = requireTenant(ctx);
    const b = parse(z.object({ ...details, branchId: uuid }), body);
    if (!b.guardianPhone && !b.guardianEmail)
      throw badRequest('no_contact', "Give the parent's phone number or email");
    this.authz.authorize(ctx, 'admissions.manage', { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.refs(trx, b.branchId, b);
      const number = await nextCounter(trx, 'admission_enquiry');
      const row = await trx
        .insertInto('app.admission_enquiry')
        .values({
          tenant_id: tenant.tenantId,
          number,
          branch_id: b.branchId,
          ...columns(b),
          child_name: b.childName,
          guardian_name: b.guardianName,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.admission_event')
        .values({
          tenant_id: tenant.tenantId,
          enquiry_id: row.id,
          from_stage: null,
          to_stage: 'enquiry',
          actor_user_id: requireSession(ctx).userId,
          at: new Date(),
        })
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'admission.created',
        { type: 'admission_enquiry', id: row.id },
        { number },
      );
      return { id: row.id, number };
    });
  }

  @Get(':enquiryId')
  @RequirePermission('admissions.view')
  async get(@Param('enquiryId') enquiryId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, enquiryId);
    return this.db.run(ctx, async (trx) => {
      const e = await this.load(ctx, trx, id, 'admissions.view');
      const tree = await this.people.tree(ctx, trx);
      const events = await trx
        .selectFrom('app.admission_event as ev')
        .leftJoin('identity.user_account as u', 'u.id', 'ev.actor_user_id')
        .select(['ev.from_stage', 'ev.to_stage', 'ev.note', 'ev.at', 'u.display_name as actor'])
        .where('ev.enquiry_id', '=', id)
        .orderBy('ev.at')
        .execute();
      return {
        id: e.id,
        number: Number(e.number),
        branchId: e.branch_id,
        academicYearId: e.academic_year_id,
        groupId: e.group_id,
        group: e.group_id && tree.get(e.group_id) ? tree.displayName(e.group_id) : null,
        childName: e.child_name,
        dateOfBirth: e.date_of_birth,
        gender: e.gender,
        guardianName: e.guardian_name,
        guardianPhone: e.guardian_phone,
        guardianEmail: e.guardian_email,
        relationship: e.relationship,
        source: e.source,
        stage: e.stage,
        next: TRANSITIONS[e.stage],
        assignedToMembershipId: e.assigned_to_membership_id,
        visitAt: e.visit_at,
        testAt: e.test_at,
        testScore: e.test_score === null ? null : Number(e.test_score),
        offerExpiresOn: e.offer_expires_on,
        notes: e.notes,
        studentId: e.student_id,
        createdAt: e.created_at,
        events: events.map((ev) => ({
          from: ev.from_stage,
          to: ev.to_stage,
          note: ev.note,
          at: ev.at,
          actor: ev.actor,
        })),
        canManage: this.authz.can(ctx, 'admissions.manage', { branchId: e.branch_id }),
      };
    });
  }

  @Patch(':enquiryId')
  @RequirePermission('admissions.manage')
  async update(
    @Param('enquiryId') enquiryId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, enquiryId);
    const b = parse(
      z.object(
        Object.fromEntries(Object.entries(details).map(([k, v]) => [k, v.optional()])),
      ) as z.ZodType<Details>,
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const e = await this.load(ctx, trx, id, 'admissions.manage');
      if (e.stage === 'admitted')
        throw conflict('admitted', 'This enquiry is already admitted; edit the student instead');
      const nextPhone = b.guardianPhone !== undefined ? b.guardianPhone : e.guardian_phone;
      const nextEmail = b.guardianEmail !== undefined ? b.guardianEmail : e.guardian_email;
      if (!nextPhone && !nextEmail)
        throw badRequest('no_contact', "Keep the parent's phone number or email");
      await this.refs(trx, e.branch_id, b);
      await trx
        .updateTable('app.admission_enquiry')
        .set({ ...columns(b), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'admission.updated',
        { type: 'admission_enquiry', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  /** Moves the enquiry on. Admitting creates the student, the parent and the enrolment together. */
  @Post(':enquiryId/stage')
  @RequirePermission('admissions.manage')
  async move(
    @Param('enquiryId') enquiryId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const tenant = requireTenant(ctx);
    const id = parse(uuid, enquiryId);
    const b = parse(
      z.object({
        stage: z.enum(STAGES),
        note: optText(2000),
        groupId: uuid.optional(),
        admissionNo: optText(40),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const e = await this.load(ctx, trx, id, 'admissions.manage');
      if (!TRANSITIONS[e.stage].includes(b.stage))
        throw conflict(
          'invalid_transition',
          `An enquiry at "${e.stage}" cannot move to "${b.stage}"`,
        );
      let studentId: string | null = null;
      if (b.stage === 'admitted') {
        const groupId = b.groupId ?? e.group_id;
        if (!groupId) throw badRequest('group_required', 'Choose the group the student joins');
        const tree = await this.people.tree(ctx, trx);
        // Admitting is the front desk's job: admissions.manage at the branch is enough to create the student.
        const g = this.people.assertManageGroup(ctx, tree, groupId, 'admissions.manage');
        if (g.branch_id !== e.branch_id)
          throw badRequest('invalid_group', "The group is not in the enquiry's branch");
        const today = todayIn(tenant.timezone);
        const admissionNo = b.admissionNo ?? String(await nextCounter(trx, 'admission_no'));
        const s = await trx
          .insertInto('app.student')
          .values({
            tenant_id: tenant.tenantId,
            branch_id: g.branch_id,
            group_id: groupId,
            full_name: e.child_name,
            admission_no: admissionNo,
            date_of_birth: e.date_of_birth,
            gender: e.gender,
            admitted_on: today,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
          .catch((err: { code?: string }) => {
            if (err.code === '23505')
              throw conflict('duplicate', 'A student with this admission number already exists');
            throw err;
          });
        studentId = s.id;
        await this.people.enrolInCurrentYear(trx, tenant.tenantId, s.id, groupId, null, today);
        await this.people.attachGuardian(
          trx,
          tenant.tenantId,
          s.id,
          { fullName: e.guardian_name, phone: e.guardian_phone, email: e.guardian_email },
          e.relationship,
          true,
        );
        await this.audit.record(
          trx,
          ctx,
          'student.created',
          { type: 'student', id: s.id },
          { fromEnquiry: id, groupId },
        );
      }
      await trx
        .updateTable('app.admission_enquiry')
        .set({
          stage: b.stage,
          ...(studentId ? { student_id: studentId, group_id: b.groupId ?? e.group_id } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await trx
        .insertInto('app.admission_event')
        .values({
          tenant_id: tenant.tenantId,
          enquiry_id: id,
          from_stage: e.stage,
          to_stage: b.stage,
          note: b.note,
          actor_user_id: requireSession(ctx).userId,
          at: new Date(),
        })
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'admission.stage_changed',
        { type: 'admission_enquiry', id },
        { from: e.stage, to: b.stage },
      );
      return { id, stage: b.stage, studentId };
    });
  }

  private async load(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const e = await trx
      .selectFrom('app.admission_enquiry')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!e) throw notFound('Enquiry');
    this.authz.authorize(ctx, permission, { branchId: e.branch_id });
    return e;
  }

  private async refs(trx: TenantTrx, branchId: string, b: Details) {
    const branch = await trx
      .selectFrom('app.branch')
      .select('id')
      .where('id', '=', branchId)
      .executeTakeFirst();
    if (!branch) throw notFound('Branch');
    if (b.groupId) {
      const g = await trx
        .selectFrom('app.academic_group')
        .select('branch_id')
        .where('id', '=', b.groupId)
        .executeTakeFirst();
      if (!g || g.branch_id !== branchId)
        throw badRequest('invalid_group', 'The group is not in this branch');
    }
    if (b.academicYearId) {
      const y = await trx
        .selectFrom('app.academic_year')
        .select('id')
        .where('id', '=', b.academicYearId)
        .executeTakeFirst();
      if (!y) throw badRequest('invalid_year', 'The academic year was not found');
    }
    if (b.assignedToMembershipId) {
      const m = await trx
        .selectFrom('app.membership')
        .select('id')
        .where('id', '=', b.assignedToMembershipId)
        .executeTakeFirst();
      if (!m) throw badRequest('invalid_assignee', 'The assignee is not a member');
    }
  }
}
