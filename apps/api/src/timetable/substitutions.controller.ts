import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { isoWeekday } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { TimetableService } from './timetable.service';

const MANAGE = 'substitutions.manage';

/**
 * Substitutions (ADR 0008 §2): one per slot and date, either a free substitute
 * teacher or "cancelled". The substitute may then mark that period's attendance.
 */
@Controller('v1')
export class SubstitutionsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly timetable: TimetableService,
  ) {}

  @Get('substitutions')
  @RequirePermission(MANAGE)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ date: isoDate, branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const subs = await trx
        .selectFrom('app.substitution as x')
        .leftJoin('app.staff as st', 'st.id', 'x.substitute_staff_id')
        .select([
          'x.id',
          'x.slot_id',
          'x.on_date',
          'x.substitute_staff_id',
          'x.cancelled',
          'x.reason',
          'st.full_name as substitute_name',
        ])
        .where('x.on_date', '=', f.date)
        .execute();
      if (!subs.length) return { substitutions: [] };
      const slots = new Map(
        (await this.timetable.slots(trx, { ids: subs.map((s) => s.slot_id) })).map((s) => [
          s.id,
          s,
        ]),
      );
      return {
        substitutions: subs
          .filter((s) => {
            const slot = slots.get(s.slot_id);
            return (
              slot &&
              (!f.branchId || slot.branch_id === f.branchId) &&
              this.authz.can(ctx, MANAGE, tree.target(slot.group_id))
            );
          })
          .map((s) => ({
            id: s.id,
            date: s.on_date,
            cancelled: s.cancelled,
            reason: s.reason,
            substituteStaffId: s.substitute_staff_id,
            substituteName: s.substitute_name,
            slot: this.timetable.view(slots.get(s.slot_id)!, tree),
          })),
      };
    });
  }

  /** A teacher's lessons on a date (when they are away), with any cover already arranged. */
  @Get('substitutions/needs')
  @RequirePermission(MANAGE)
  async needs(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ staffId: uuid, date: isoDate }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const yearId = await this.timetable.currentYear(trx);
      const slots = (
        await this.timetable.slots(trx, {
          yearId,
          staffId: f.staffId,
          weekday: isoWeekday(f.date),
        })
      ).filter((s) => this.authz.can(ctx, MANAGE, tree.target(s.group_id)));
      const subs = slots.length
        ? await trx
            .selectFrom('app.substitution as x')
            .leftJoin('app.staff as st', 'st.id', 'x.substitute_staff_id')
            .select(['x.id', 'x.slot_id', 'x.cancelled', 'x.substitute_staff_id', 'st.full_name'])
            .where(
              'x.slot_id',
              'in',
              slots.map((s) => s.id),
            )
            .where('x.on_date', '=', f.date)
            .execute()
        : [];
      return {
        date: f.date,
        lessons: slots.map((s) => {
          const sub = subs.find((x) => x.slot_id === s.id);
          return {
            slot: this.timetable.view(s, tree),
            substitution: sub
              ? {
                  id: sub.id,
                  cancelled: sub.cancelled,
                  substituteStaffId: sub.substitute_staff_id,
                  substituteName: sub.full_name,
                }
              : null,
          };
        }),
      };
    });
  }

  /**
   * Staff on approved leave on a date who have lessons in classes the caller arranges
   * cover for (ADR 0013 §2): the starting point for substitutions.
   */
  @Get('substitutions/away')
  @RequirePermission(MANAGE)
  async away(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ date: isoDate }), q);
    return this.db.run(ctx, async (trx) => {
      const ids = await this.onLeave(trx, f.date);
      if (!ids.length) return { date: f.date, staff: [] };
      const tree = await this.people.tree(ctx, trx);
      const yearId = await this.timetable.currentYear(trx);
      const slots = yearId
        ? (await this.timetable.slots(trx, { yearId, weekday: isoWeekday(f.date) })).filter(
            (s) =>
              s.staff_id &&
              ids.includes(s.staff_id) &&
              this.authz.can(ctx, MANAGE, tree.target(s.group_id)),
          )
        : [];
      const covered = slots.length
        ? new Set(
            (
              await trx
                .selectFrom('app.substitution')
                .select('slot_id')
                .where(
                  'slot_id',
                  'in',
                  slots.map((s) => s.id),
                )
                .where('on_date', '=', f.date)
                .execute()
            ).map((x) => x.slot_id),
          )
        : new Set<string>();
      const names = await trx
        .selectFrom('app.staff')
        .select(['id', 'full_name'])
        .where('id', 'in', ids)
        .execute();
      return {
        date: f.date,
        staff: names
          .map((n) => {
            const mine = slots.filter((s) => s.staff_id === n.id);
            return {
              staffId: n.id,
              name: n.full_name,
              lessons: mine.length,
              uncovered: mine.filter((s) => !covered.has(s.id)).length,
            };
          })
          .filter((x) => x.lessons > 0)
          .sort((a, b) => b.uncovered - a.uncovered || a.name.localeCompare(b.name)),
      };
    });
  }

  /** Staff with approved leave covering a date. */
  private async onLeave(trx: TenantTrx, date: string): Promise<string[]> {
    const rows = await trx
      .selectFrom('app.leave_request')
      .select('staff_id')
      .distinct()
      .where('status', '=', 'approved')
      .where('starts_on', '<=', date)
      .where('ends_on', '>=', date)
      .execute();
    return rows.map((r) => r.staff_id);
  }

  /** Free teachers for a slot on a date: subject teachers first, then the least busy. */
  @Get('substitutions/suggest')
  @RequirePermission(MANAGE)
  async suggest(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ slotId: uuid, date: isoDate }), q);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const slot = await this.timetable.slot(trx, f.slotId);
      this.authz.authorize(ctx, MANAGE, tree.target(slot.group_id));
      const staff = await trx
        .selectFrom('app.staff as st')
        .leftJoin('app.staff_subject as ss', (j) =>
          j.onRef('ss.staff_id', '=', 'st.id').on('ss.subject_id', '=', slot.subject_id),
        )
        .select(['st.id', 'st.full_name', 'st.designation', 'ss.subject_id'])
        .where('st.branch_id', '=', slot.branch_id)
        .where('st.status', '=', 'active')
        .where('st.membership_id', 'is not', null)
        .execute();
      const day = await this.timetable.slots(trx, {
        yearId: slot.academic_year_id,
        weekday: slot.weekday,
      });
      // Staff on approved leave that day are not free, whatever the timetable says (ADR 0013 §2).
      const away = new Set(await this.onLeave(trx, f.date));
      const out = [];
      for (const s of staff) {
        if (s.id === slot.staff_id || away.has(s.id)) continue;
        if (await this.timetable.staffBusy(trx, s.id, slot, f.date)) continue;
        out.push({
          staffId: s.id,
          name: s.full_name,
          designation: s.designation,
          teachesSubject: !!s.subject_id,
          lessonsThatDay: day.filter((d) => d.staff_id === s.id).length,
        });
      }
      out.sort(
        (a, b) =>
          Number(b.teachesSubject) - Number(a.teachesSubject) ||
          a.lessonsThatDay - b.lessonsThatDay ||
          a.name.localeCompare(b.name),
      );
      return { suggestions: out.slice(0, 20) };
    });
  }

  /** Creates or replaces the cover for a slot on a date. */
  @Post('substitutions')
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z
        .object({
          slotId: uuid,
          date: isoDate,
          substituteStaffId: uuid.nullish(),
          cancelled: z.boolean().default(false),
          reason: optText(300),
        })
        .refine((x) => x.cancelled !== !!x.substituteStaffId, {
          message: 'Choose a substitute or cancel the lesson',
          path: ['substituteStaffId'],
        }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const slot = await this.timetable.slot(trx, b.slotId);
      this.authz.authorize(ctx, MANAGE, tree.target(slot.group_id));
      if (isoWeekday(b.date) !== slot.weekday)
        throw badRequest('wrong_day', 'This lesson is not on that day');
      if (!(await this.timetable.isWorkingDay(trx, slot.branch_id, b.date)))
        throw badRequest('not_a_working_day', 'That date is not a working day');
      if (b.substituteStaffId) {
        if (b.substituteStaffId === slot.staff_id)
          throw badRequest('same_teacher', 'Choose someone other than the usual teacher');
        const st = await trx
          .selectFrom('app.staff')
          .select(['status'])
          .where('id', '=', b.substituteStaffId)
          .executeTakeFirst();
        if (!st) throw notFound('Staff member');
        if (st.status !== 'active') throw conflict('staff_left', 'This staff member has left');
        await this.timetable.lock(trx, slot.academic_year_id);
        if (await this.timetable.staffBusy(trx, b.substituteStaffId, slot, b.date))
          throw conflict('substitute_busy', 'This teacher has another lesson at that time');
      }
      const row = await trx
        .insertInto('app.substitution')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          slot_id: b.slotId,
          on_date: b.date,
          substitute_staff_id: b.substituteStaffId ?? null,
          cancelled: b.cancelled,
          reason: b.reason,
          created_by_user_id: requireSession(ctx).userId,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'slot_id', 'on_date']).doUpdateSet({
            substitute_staff_id: b.substituteStaffId ?? null,
            cancelled: b.cancelled,
            reason: b.reason,
            created_by_user_id: requireSession(ctx).userId,
          }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        b.cancelled ? 'substitution.cancelled_lesson' : 'substitution.assigned',
        { type: 'substitution', id: row.id },
        { slotId: b.slotId, date: b.date, substituteStaffId: b.substituteStaffId ?? null },
      );
      return { id: row.id };
    });
  }

  @Delete('substitutions/:substitutionId')
  @RequirePermission(MANAGE)
  @HttpCode(204)
  async remove(@Param('substitutionId') substitutionId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, substitutionId);
    await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const sub = await trx
        .selectFrom('app.substitution')
        .select(['slot_id', 'on_date'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!sub) throw notFound('Substitution');
      const slot = await this.timetable.slot(trx, sub.slot_id);
      this.authz.authorize(ctx, MANAGE, tree.target(slot.group_id));
      await trx.deleteFrom('app.substitution').where('id', '=', id).execute();
      await this.audit.record(
        trx,
        ctx,
        'substitution.removed',
        { type: 'substitution', id },
        { slotId: sub.slot_id, date: sub.on_date },
      );
    });
  }
}
