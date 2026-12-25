import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { allClashes } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { myStaffId, TimetableService } from './timetable.service';

const VIEW = 'timetable.view';
const MANAGE = 'timetable.manage';

const slotInput = z.object({
  groupId: uuid,
  weekday: z.number().int().min(1).max(7),
  periodId: uuid,
  subjectId: uuid,
  staffId: uuid.nullish(),
  roomId: uuid.nullish(),
  academicYearId: uuid.optional(),
});

/**
 * Class- and teacher-wise timetables (ADR 0008 §1). A slot is a group's lesson in a
 * period on a weekday; teacher, room and group clashes are refused with the clashing
 * slots listed.
 */
@Controller('v1')
export class TimetableController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly timetable: TimetableService,
  ) {}

  /**
   * One of `groupId` (with the groups above it, so a Class 6 assembly shows in 6A),
   * `staffId`, `roomId`, or `mine=1` (my lessons as a teacher, or my / my children's
   * classes). Only slots the caller may view are returned.
   */
  @Get('timetable')
  @RequirePermission(VIEW)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        groupId: uuid.optional(),
        staffId: uuid.optional(),
        roomId: uuid.optional(),
        mine: z.enum(['1', 'true']).optional(),
        yearId: uuid.optional(),
      }),
      q,
    );
    if ([f.groupId, f.staffId, f.roomId, f.mine].filter(Boolean).length !== 1)
      throw badRequest('invalid_filter', 'Give one of groupId, staffId, roomId or mine');
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const yearId = await this.timetable.currentYear(trx, f.yearId);
      let rows;
      let staffId: string | null = null;
      if (f.groupId) {
        if (!tree.get(f.groupId)) throw notFound('Group');
        rows = await this.timetable.slots(trx, {
          yearId,
          groupIds: tree.chain(f.groupId).map((g) => g.id),
        });
      } else if (f.staffId) {
        rows = await this.timetable.slots(trx, { yearId, staffId: f.staffId });
      } else if (f.roomId) {
        rows = await this.timetable.slots(trx, { yearId, roomId: f.roomId });
      } else {
        staffId = await myStaffId(trx, ctx);
        if (staffId) rows = await this.timetable.slots(trx, { yearId, staffId });
        else {
          const s = requireMember(ctx).subject;
          rows = await this.timetable.slots(trx, {
            yearId,
            groupIds: [...new Set([...s.enrolledGroupIds, ...s.childGroupIds])],
          });
        }
      }
      // Teachers always see their own lessons; otherwise the group must be in scope.
      const visible = rows.filter(
        (r) =>
          (staffId && r.staff_id === staffId) ||
          this.authz.can(ctx, VIEW, { ...tree.target(r.group_id), subjectId: r.subject_id }),
      );
      return {
        academicYearId: yearId,
        staffId,
        slots: visible.map((r) => this.timetable.view(r, tree)),
      };
    });
  }

  @Post('timetable/slots')
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(slotInput, body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const yearId = await this.timetable.currentYear(trx, b.academicYearId);
      const fields = await this.checked(ctx, trx, tree, {
        groupId: b.groupId,
        weekday: b.weekday,
        periodId: b.periodId,
        subjectId: b.subjectId,
        staffId: b.staffId ?? null,
        roomId: b.roomId ?? null,
      });
      await this.timetable.lock(trx, yearId);
      await this.timetable.assertNoClash(trx, tree, { id: 'new', ...fields }, yearId);
      const row = await trx
        .insertInto('app.timetable_slot')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: fields.branchId,
          academic_year_id: yearId,
          group_id: b.groupId,
          period_id: b.periodId,
          weekday: b.weekday,
          subject_id: b.subjectId,
          staff_id: fields.staffId,
          room_id: fields.roomId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'timetable.slot_created',
        { type: 'timetable_slot', id: row.id },
        { groupId: b.groupId, weekday: b.weekday, periodId: b.periodId },
      );
      return this.timetable.view(await this.timetable.slot(trx, row.id), tree);
    });
  }

  @Patch('timetable/slots/:slotId')
  @RequirePermission(MANAGE)
  async update(@Param('slotId') slotId: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, slotId);
    const b = parse(slotInput.omit({ academicYearId: true }).partial(), body);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const cur = await this.timetable.slot(trx, id);
      this.authz.authorize(ctx, MANAGE, tree.target(cur.group_id));
      const fields = await this.checked(ctx, trx, tree, {
        groupId: b.groupId ?? cur.group_id,
        weekday: b.weekday ?? cur.weekday,
        periodId: b.periodId ?? cur.period_id,
        subjectId: b.subjectId ?? cur.subject_id,
        staffId: b.staffId === undefined ? cur.staff_id : b.staffId,
        roomId: b.roomId === undefined ? cur.room_id : b.roomId,
      });
      await this.timetable.lock(trx, cur.academic_year_id);
      await this.timetable.assertNoClash(trx, tree, { id, ...fields }, cur.academic_year_id);
      await trx
        .updateTable('app.timetable_slot')
        .set({
          branch_id: fields.branchId,
          group_id: fields.groupId,
          weekday: fields.weekday,
          period_id: fields.periodId,
          subject_id: fields.subjectId,
          staff_id: fields.staffId,
          room_id: fields.roomId,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'timetable.slot_updated',
        { type: 'timetable_slot', id },
        { changed: Object.keys(b) },
      );
      return this.timetable.view(await this.timetable.slot(trx, id), tree);
    });
  }

  @Delete('timetable/slots/:slotId')
  @RequirePermission(MANAGE)
  @HttpCode(204)
  async remove(@Param('slotId') slotId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, slotId);
    await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const cur = await this.timetable.slot(trx, id);
      this.authz.authorize(ctx, MANAGE, tree.target(cur.group_id));
      await trx.deleteFrom('app.timetable_slot').where('id', '=', id).execute();
      await this.audit.record(
        trx,
        ctx,
        'timetable.slot_deleted',
        { type: 'timetable_slot', id },
        { groupId: cur.group_id, weekday: cur.weekday, periodId: cur.period_id },
      );
    });
  }

  /** Clashes already in the timetable (for example after periods were moved), in scope. */
  @Get('timetable/clashes')
  @RequirePermission(MANAGE)
  async clashes(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ yearId: uuid.optional(), branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const yearId = await this.timetable.currentYear(trx, f.yearId);
      const rows = await this.timetable.slots(trx, { yearId });
      const byId = new Map(rows.map((r) => [r.id, r]));
      const pairs = allClashes(
        rows.map((r) => this.timetable.like(r)),
        this.timetable.related(tree),
      ).filter((p) => {
        const a = byId.get(p.a)!;
        const b = byId.get(p.b)!;
        if (f.branchId && a.branch_id !== f.branchId && b.branch_id !== f.branchId) return false;
        return (
          this.authz.can(ctx, MANAGE, tree.target(a.group_id)) ||
          this.authz.can(ctx, MANAGE, tree.target(b.group_id))
        );
      });
      return {
        clashes: pairs.map((p) => ({
          reasons: p.reasons,
          a: this.timetable.view(byId.get(p.a)!, tree),
          b: this.timetable.view(byId.get(p.b)!, tree),
        })),
      };
    });
  }

  /** Validates a slot's references and returns it with its branch and period times. */
  private async checked(
    ctx: RequestContext,
    trx: TenantTrx,
    tree: GroupTree,
    s: {
      groupId: string;
      weekday: number;
      periodId: string;
      subjectId: string;
      staffId: string | null;
      roomId: string | null;
    },
  ) {
    const group = tree.get(s.groupId);
    if (!group || group.archived_at) throw notFound('Group');
    this.authz.authorize(ctx, MANAGE, tree.target(s.groupId));
    const period = await trx
      .selectFrom('app.period as p')
      .innerJoin('app.bell_schedule as b', 'b.id', 'p.bell_schedule_id')
      .select(['p.kind', 'p.starts_at', 'p.ends_at', 'b.branch_id', 'b.days'])
      .where('p.id', '=', s.periodId)
      .executeTakeFirst();
    if (!period) throw notFound('Period');
    if (period.branch_id !== group.branch_id)
      throw badRequest('wrong_branch', 'This period belongs to another branch');
    if (period.kind !== 'period')
      throw badRequest('not_a_teaching_period', 'Lessons go in teaching periods, not breaks');
    if (!period.days.includes(s.weekday))
      throw badRequest('not_on_this_day', 'This bell schedule is not used on that day');
    const subject = await trx
      .selectFrom('app.subject')
      .select('id')
      .where('id', '=', s.subjectId)
      .executeTakeFirst();
    if (!subject) throw notFound('Subject');
    if (s.staffId) {
      const staff = await trx
        .selectFrom('app.staff')
        .select('status')
        .where('id', '=', s.staffId)
        .executeTakeFirst();
      if (!staff) throw notFound('Staff member');
      if (staff.status !== 'active') throw conflict('staff_left', 'This staff member has left');
    }
    if (s.roomId) {
      const room = await trx
        .selectFrom('app.room')
        .select(['branch_id', 'archived_at'])
        .where('id', '=', s.roomId)
        .executeTakeFirst();
      if (!room || room.archived_at) throw notFound('Room');
      if (room.branch_id !== group.branch_id)
        throw badRequest('wrong_branch', 'This room is in another branch');
    }
    return { ...s, branchId: group.branch_id, startsAt: period.starts_at, endsAt: period.ends_at };
  }
}
