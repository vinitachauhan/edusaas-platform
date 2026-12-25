import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Relationship } from '@edusaas/db';
import type { Target } from '@edusaas/permissions';
import { AuthorizationService } from '../authz/authorization.service';
import { badRequest, forbidden, notFound } from '../common/errors';
import { requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { termsFor } from '../common/tenant-data';
import { GroupTree } from '../org/group-tree';
import type { TenantTrx } from '../tenancy/tenant-db.service';

const NO_STUDENT = '00000000-0000-0000-0000-000000000000';

export interface GuardianFields {
  fullName: string;
  phone?: string | null;
  email?: string | null;
  occupation?: string | null;
  address?: string | null;
}

/** Shared lookups for student, parent and staff records (ADR 0007 §4). */
@Injectable()
export class PeopleService {
  constructor(private readonly authz: AuthorizationService) {}

  tree(ctx: RequestContext, trx: TenantTrx) {
    return GroupTree.load(trx, termsFor(requireTenant(ctx)));
  }

  /** Loads a student and checks `permission` on it: 404 if not in this tenant, 403 if out of scope. */
  async student(
    ctx: RequestContext,
    trx: TenantTrx,
    id: string,
    permission: string,
    tree?: GroupTree,
  ) {
    const s = await trx
      .selectFrom('app.student')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('Student');
    const t = tree ?? (await this.tree(ctx, trx));
    const target: Target = { ...t.target(s.group_id), studentId: s.id };
    this.authz.authorize(ctx, permission, target);
    return { student: s, target, tree: t };
  }

  /**
   * Which students the caller may see with `permission`, as SQL-friendly lists:
   * whole groups they can reach, plus individual students (self, linked children).
   * `all` when nothing needs filtering (whole-organisation access).
   */
  visibility(ctx: RequestContext, tree: GroupTree, permission: string) {
    // A student id no one has: group and branch grants ignore it, while self and
    // linked_children grants then match only named students, never a whole group
    // (they reach "my child's section" for notices, not for lists of classmates).
    const studentId = NO_STUDENT;
    if (this.authz.can(ctx, permission, { studentId })) return { all: true as const };
    const groupIds = tree.groups
      .filter((g) => this.authz.can(ctx, permission, { ...tree.target(g.id), studentId }))
      .map((g) => g.id);
    const subject = requireMember(ctx).subject;
    const personal = [...subject.studentIds, ...subject.childStudentIds];
    return { all: false as const, groupIds, studentIds: personal };
  }

  /** Students who share a parent, plus explicit sibling links. */
  async siblings(trx: TenantTrx, studentId: string) {
    const { rows } = await sql<{
      id: string;
      full_name: string;
      group_id: string;
      admission_no: string | null;
      via: string;
    }>`
      select s.id, s.full_name, s.group_id, s.admission_no, 'link' as via
        from app.sibling_link l
        join app.student s on s.id = case when l.student_id = ${studentId} then l.sibling_id else l.student_id end
       where l.student_id = ${studentId} or l.sibling_id = ${studentId}
      union
      select s.id, s.full_name, s.group_id, s.admission_no, 'guardian' as via
        from app.student_guardian a
        join app.student_guardian b on b.guardian_id = a.guardian_id and b.student_id <> a.student_id
        join app.student s on s.id = b.student_id
       where a.student_id = ${studentId}`.execute(trx);
    const byId = new Map<string, (typeof rows)[number] & { vias: string[] }>();
    for (const r of rows) {
      const hit = byId.get(r.id);
      if (hit) hit.vias.push(r.via);
      else byId.set(r.id, { ...r, vias: [r.via] });
    }
    return [...byId.values()];
  }

  /**
   * Keeps app.guardian_link (which drives the linked_children scope) in step with a
   * parent record's students, once the parent has an app account.
   */
  async syncGuardianLinks(trx: TenantTrx, guardianId: string) {
    const g = await trx
      .selectFrom('app.guardian')
      .select(['membership_id'])
      .where('id', '=', guardianId)
      .executeTakeFirst();
    if (!g?.membership_id) return;
    const links = await trx
      .selectFrom('app.student_guardian')
      .select(['student_id', 'relationship'])
      .where('guardian_id', '=', guardianId)
      .execute();
    if (links.length)
      await trx
        .insertInto('app.guardian_link')
        .values(
          links.map((l) => ({
            tenant_id: sql<string>`app.current_tenant_id()`,
            student_id: l.student_id,
            guardian_membership_id: g.membership_id!,
            relationship: l.relationship,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'student_id', 'guardian_membership_id']).doNothing(),
        )
        .execute();
  }

  /** After a parent record is unlinked from a student: their account loses that child too. */
  async unlinkGuardianAccount(trx: TenantTrx, guardianId: string, studentId: string) {
    const g = await trx
      .selectFrom('app.guardian')
      .select('membership_id')
      .where('id', '=', guardianId)
      .executeTakeFirst();
    if (!g?.membership_id) return;
    await trx
      .deleteFrom('app.guardian_link')
      .where('guardian_membership_id', '=', g.membership_id)
      .where('student_id', '=', studentId)
      .execute();
  }

  /** The tenant's role made from a template (student, parent), for invitations. */
  async templateRole(trx: TenantTrx, templateKey: string) {
    const r = await trx
      .selectFrom('app.role')
      .select(['id', 'name'])
      .where('template_key', '=', templateKey)
      .where('enabled', '=', true)
      .orderBy('created_at')
      .executeTakeFirst();
    if (!r)
      throw badRequest('role_missing', `This organisation has no active "${templateKey}" role`);
    return r;
  }

  assertManageGroup(
    ctx: RequestContext,
    tree: GroupTree,
    groupId: string,
    permission = 'students.manage',
  ) {
    const g = tree.get(groupId);
    if (!g) throw badRequest('invalid_group', 'The group was not found');
    if (g.archived_at) throw badRequest('group_archived', 'This group is archived');
    if (!this.authz.can(ctx, permission, tree.target(groupId))) throw forbidden();
    return g;
  }

  // ---------------------------------------------------------------- shared writes

  async enrolInCurrentYear(
    trx: TenantTrx,
    tenantId: string,
    studentId: string,
    groupId: string,
    rollNo: string | null | undefined,
    startedOn: string,
  ) {
    const year = await trx
      .selectFrom('app.academic_year')
      .select('id')
      .where('is_current', '=', true)
      .executeTakeFirst();
    if (!year) return;
    await trx
      .insertInto('app.student_enrolment')
      .values({
        tenant_id: tenantId,
        student_id: studentId,
        academic_year_id: year.id,
        group_id: groupId,
        roll_no: rollNo ?? null,
        started_on: startedOn,
      })
      .execute();
  }

  /** Finds the parent by phone or email in this tenant, or creates the record; then links it. */
  async attachGuardian(
    trx: TenantTrx,
    tenantId: string,
    studentId: string,
    g: GuardianFields,
    rel: Relationship,
    isPrimary: boolean,
    emergencyContact = true,
  ): Promise<string> {
    const digits = g.phone?.replace(/[^0-9]/g, '').slice(-10);
    const existing = await trx
      .selectFrom('app.guardian')
      .select(['id', 'phone'])
      .where((eb) =>
        eb.or([
          ...(g.email ? [eb(sql`lower(email)`, '=', g.email.toLowerCase())] : []),
          ...(digits
            ? [eb(sql`right(regexp_replace(phone, '[^0-9]', '', 'g'), 10)`, '=', digits)]
            : []),
        ]),
      )
      .executeTakeFirst();
    const id =
      existing?.id ??
      (
        await trx
          .insertInto('app.guardian')
          .values({
            tenant_id: tenantId,
            full_name: g.fullName,
            phone: g.phone ?? null,
            email: g.email ?? null,
            occupation: g.occupation,
            address: g.address,
          })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id;
    await this.linkGuardian(trx, tenantId, studentId, id, rel, isPrimary, emergencyContact);
    return id;
  }

  async linkGuardian(
    trx: TenantTrx,
    tenantId: string,
    studentId: string,
    guardianId: string,
    rel: Relationship,
    isPrimary: boolean,
    emergencyContact: boolean,
  ) {
    if (isPrimary)
      await trx
        .updateTable('app.student_guardian')
        .set({ is_primary: false })
        .where('student_id', '=', studentId)
        .execute();
    await trx
      .insertInto('app.student_guardian')
      .values({
        tenant_id: tenantId,
        student_id: studentId,
        guardian_id: guardianId,
        relationship: rel,
        is_primary: isPrimary,
        emergency_contact: emergencyContact,
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'student_id', 'guardian_id']).doUpdateSet({
          relationship: rel,
          is_primary: isPrimary,
          emergency_contact: emergencyContact,
        }),
      )
      .execute();
    await this.syncGuardianLinks(trx, guardianId);
  }
}
