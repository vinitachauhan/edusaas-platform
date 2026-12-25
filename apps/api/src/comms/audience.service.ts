import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { type Audience, audienceIncludes } from '@edusaas/domain';
import type { Target } from '@edusaas/permissions';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuthorizationService } from '../authz/authorization.service';
import { badRequest } from '../common/errors';
import { requireMember, type RequestContext } from '../common/request-context';
import type { GroupTree } from '../org/group-tree';
import type { TenantTrx } from '../tenancy/tenant-db.service';

/** Where an item is for: the organisation (both null), a branch, or a group and its children. */
export interface Place {
  branchId: string | null;
  groupId: string | null;
}

export interface Recipient {
  membershipId: string | null;
  guardianId: string | null;
  studentId: string | null;
  kind: Audience;
}

/**
 * The audience model shared by notices, class posts and calendar events
 * (ADR 0011 §1): who may post at a place, who sees an item, and who is told.
 */
@Injectable()
export class AudienceService {
  constructor(private readonly authz: AuthorizationService) {}

  /** Students, parents, staff: a person can be several. */
  viewerKinds(ctx: RequestContext): Audience[] {
    const m = requireMember(ctx);
    const kinds: Audience[] = [];
    if (m.subject.studentIds.length) kinds.push('students');
    if (m.subject.childStudentIds.length) kinds.push('parents');
    if (m.grants.some((g) => g.scope.type !== 'self' && g.scope.type !== 'linked_children'))
      kinds.push('staff');
    return kinds;
  }

  /** The staff target for posting at a place: self and linked_children never match it. */
  postTarget(tree: GroupTree, place: Place): Target {
    if (place.groupId) return { ...tree.target(place.groupId), studentId: NO_STUDENT };
    if (place.branchId) return { branchId: place.branchId, studentId: NO_STUDENT };
    return { studentId: NO_STUDENT };
  }

  /** Normalises a requested place: a group's branch comes from the group. */
  resolvePlace(tree: GroupTree, place: Place): Place {
    if (place.groupId) {
      const g = tree.get(place.groupId);
      if (!g) throw badRequest('unknown_group', 'That class or section does not exist');
      return { branchId: g.branch_id, groupId: g.id };
    }
    return { branchId: place.branchId, groupId: null };
  }

  canPost(ctx: RequestContext, tree: GroupTree, place: Place, permission: string): boolean {
    return this.authz.can(ctx, permission, this.postTarget(tree, place));
  }

  assertCanPost(ctx: RequestContext, tree: GroupTree, place: Place, permission: string): void {
    this.authz.authorize(ctx, permission, this.postTarget(tree, place));
  }

  /**
   * Does the viewer see an item? They hold `viewPermission` somewhere covering the
   * place (a group item is seen from the group or any group under it) and are one of
   * the audience kinds. People who could post there always see it.
   */
  canSee(
    ctx: RequestContext,
    tree: GroupTree,
    item: Place & { audience: readonly Audience[] },
    viewPermission: string,
    postPermission?: string,
  ): boolean {
    if (postPermission && this.canPost(ctx, tree, item, postPermission)) return true;
    if (!audienceIncludes(item.audience as Audience[], this.viewerKinds(ctx))) return false;
    if (item.groupId) {
      if (!tree.get(item.groupId)) return false;
      return tree
        .descendants(item.groupId)
        .some((g) => this.authz.can(ctx, viewPermission, tree.target(g)));
    }
    if (item.branchId) {
      if (this.authz.can(ctx, viewPermission, { branchId: item.branchId, studentId: NO_STUDENT }))
        return true;
      const s = requireMember(ctx).subject;
      const mine = [...s.enrolledGroupIds, ...s.childGroupIds];
      return (
        this.authz.holdsAnywhere(ctx, viewPermission) &&
        mine.some((g) => tree.get(g)?.branch_id === item.branchId)
      );
    }
    return this.authz.holdsAnywhere(ctx, viewPermission);
  }

  /** Everyone an item reaches, for notifications. Parents appear once per guardian. */
  async recipients(
    trx: TenantTrx,
    tree: GroupTree,
    place: Place,
    audience: readonly Audience[],
  ): Promise<Recipient[]> {
    const want = (k: Audience) => audience.length === 0 || audience.includes(k);
    const groupIds = place.groupId ? tree.descendants(place.groupId) : null;
    const out: Recipient[] = [];

    if (want('students') || want('parents')) {
      let q = trx.selectFrom('app.student').select(['id', 'membership_id']);
      if (groupIds) q = q.where('group_id', 'in', groupIds);
      else if (place.branchId) q = q.where('branch_id', '=', place.branchId);
      const students = await q.execute();
      if (want('students'))
        for (const s of students)
          if (s.membership_id)
            out.push({
              membershipId: s.membership_id,
              guardianId: null,
              studentId: s.id,
              kind: 'students',
            });
      if (want('parents') && students.length) {
        const seen = new Set<string>();
        for (let i = 0; i < students.length; i += 1000) {
          const links = await trx
            .selectFrom('app.student_guardian as sg')
            .innerJoin('app.guardian as g', 'g.id', 'sg.guardian_id')
            .select(['g.id', 'g.membership_id', 'sg.student_id'])
            .where(
              'sg.student_id',
              'in',
              students.slice(i, i + 1000).map((s) => s.id),
            )
            .execute();
          for (const l of links) {
            if (seen.has(l.id)) continue;
            seen.add(l.id);
            out.push({
              membershipId: l.membership_id,
              guardianId: l.id,
              studentId: l.student_id,
              kind: 'parents',
            });
          }
        }
      }
    }

    if (want('staff')) {
      let staff: string[];
      if (groupIds) {
        staff = (
          await trx
            .selectFrom('app.role_assignment')
            .select('membership_id')
            .distinct()
            .where('group_id', 'in', groupIds)
            .execute()
        ).map((r) => r.membership_id);
      } else if (place.branchId) {
        const { rows } = await sql<{ membership_id: string }>`
          select membership_id from app.staff where branch_id = ${place.branchId} and membership_id is not null
          union
          select membership_id from app.role_assignment where branch_id = ${place.branchId}`.execute(
          trx,
        );
        staff = rows.map((r) => r.membership_id);
      } else {
        const { rows } = await sql<{ membership_id: string }>`
          select distinct ra.membership_id from app.role_assignment ra
          join app.role r on r.id = ra.role_id
          where r.template_key is null or r.template_key not in ('student', 'parent')`.execute(trx);
        staff = rows.map((r) => r.membership_id);
      }
      const active = staff.length
        ? new Set(
            (
              await trx
                .selectFrom('app.membership')
                .select('id')
                .where('id', 'in', staff)
                .where('status', '=', 'active')
                .execute()
            ).map((m) => m.id),
          )
        : new Set<string>();
      for (const id of active)
        out.push({ membershipId: id, guardianId: null, studentId: null, kind: 'staff' });
    }
    return out;
  }

  /**
   * The teachers of a section: role assignments at the section or its class, at group
   * or subject scope, excluding student, parent and Class Representative roles.
   */
  async teachersOf(trx: TenantTrx, tree: GroupTree, groupId: string) {
    const chain = tree.chain(groupId).map((g) => g.id);
    if (!chain.length) return [];
    const rows = await trx
      .selectFrom('app.role_assignment as ra')
      .innerJoin('app.role as r', 'r.id', 'ra.role_id')
      .innerJoin('app.membership as m', 'm.id', 'ra.membership_id')
      .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
      .leftJoin('app.staff as s', 's.membership_id', 'm.id')
      .leftJoin('app.subject as sub', 'sub.id', 'ra.subject_id')
      .select([
        'ra.membership_id',
        'r.name as role',
        'sub.name as subject',
        sql<string>`coalesce(s.full_name, u.display_name)`.as('name'),
      ])
      .where('ra.group_id', 'in', chain)
      .where('ra.scope_type', 'in', ['group', 'subject_in_group'])
      .where((eb) =>
        eb.or([
          eb('r.template_key', 'is', null),
          eb('r.template_key', 'not in', ['student', 'parent', 'class_representative']),
        ]),
      )
      .where('m.status', '=', 'active')
      .execute();
    const out = new Map<string, { membershipId: string; name: string; roles: string[] }>();
    for (const r of rows) {
      const e = out.get(r.membership_id) ?? {
        membershipId: r.membership_id,
        name: r.name,
        roles: [],
      };
      const label = r.subject ?? r.role;
      if (!e.roles.includes(label)) e.roles.push(label);
      out.set(r.membership_id, e);
    }
    return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** A readable name for a place ("Whole organisation", a branch, "Class 6 Section A"). */
  async placeName(trx: TenantTrx, tree: GroupTree, place: Place): Promise<string> {
    if (place.groupId) return tree.displayName(place.groupId);
    if (place.branchId) {
      const b = await trx
        .selectFrom('app.branch')
        .select('name')
        .where('id', '=', place.branchId)
        .executeTakeFirst();
      return b?.name ?? 'Branch';
    }
    return 'Whole organisation';
  }
}
