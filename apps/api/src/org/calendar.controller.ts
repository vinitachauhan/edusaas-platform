import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { hhmm, isoDate, optText, text, weekdays } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const VIEW = 'org.structure.view';
const MANAGE = 'org.structure.manage';

const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
/** ISO weekday, 1 = Monday. */
const weekday = (d: string) => ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

const yearInput = z
  .object({ name: text(60), startsOn: isoDate, endsOn: isoDate, isCurrent: z.boolean().optional() })
  .refine((y) => y.endsOn > y.startsOn, {
    message: 'The year must end after it starts',
    path: ['endsOn'],
  });

const periodsInput = z.object({
  periods: z
    .array(
      z.object({
        name: text(60),
        kind: z.enum(['period', 'break', 'assembly']).default('period'),
        startsAt: hhmm,
        endsAt: hhmm,
      }),
    )
    .max(50),
});

/**
 * Academic years, terms, holidays and working days; rooms, bell schedules and
 * periods (ADR 0007 §2–3). Years are organisation-wide; the rest belong to a branch.
 */
@Controller('v1')
export class CalendarController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- academic years and terms

  @Post('academic-years')
  @RequirePermission(MANAGE)
  async createYear(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(yearInput, body);
    return this.db.run(ctx, async (trx) => {
      await this.noYearOverlap(trx, b.startsOn, b.endsOn, null);
      if (b.isCurrent)
        await trx.updateTable('app.academic_year').set({ is_current: false }).execute();
      const row = await trx
        .insertInto('app.academic_year')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          name: b.name,
          starts_on: b.startsOn,
          ends_on: b.endsOn,
          is_current: b.isCurrent ?? false,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'A year with this name already exists');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'academic_year.created',
        { type: 'academic_year', id: row.id },
        { name: b.name },
      );
      return row;
    });
  }

  @Patch('academic-years/:yearId')
  @RequirePermission(MANAGE)
  async updateYear(
    @Param('yearId') yearId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    this.authz.authorize(ctx, MANAGE, {});
    const id = parse(uuid, yearId);
    const b = parse(
      z.object({
        name: text(60).optional(),
        startsOn: isoDate.optional(),
        endsOn: isoDate.optional(),
        isCurrent: z.boolean().optional(),
        closed: z.boolean().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const y = await trx
        .selectFrom('app.academic_year')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!y) throw notFound('Academic year');
      const startsOn = b.startsOn ?? y.starts_on;
      const endsOn = b.endsOn ?? y.ends_on;
      if (endsOn <= startsOn)
        throw badRequest('invalid_dates', 'The year must end after it starts');
      if (b.startsOn || b.endsOn) {
        await this.noYearOverlap(trx, startsOn, endsOn, id);
        const outside = await trx
          .selectFrom('app.term')
          .select('id')
          .where('academic_year_id', '=', id)
          .where((eb) => eb.or([eb('starts_on', '<', startsOn), eb('ends_on', '>', endsOn)]))
          .executeTakeFirst();
        if (outside)
          throw conflict('terms_outside', 'Some terms fall outside these dates; change them first');
      }
      if (b.isCurrent)
        await trx
          .updateTable('app.academic_year')
          .set({ is_current: false })
          .where('id', '<>', id)
          .execute();
      await trx
        .updateTable('app.academic_year')
        .set({
          ...(b.name ? { name: b.name } : {}),
          starts_on: startsOn,
          ends_on: endsOn,
          ...(b.isCurrent !== undefined ? { is_current: b.isCurrent } : {}),
          ...(b.closed !== undefined ? { closed_at: b.closed ? new Date() : null } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'academic_year.updated',
        { type: 'academic_year', id },
        { fields: Object.keys(b) },
      );
      return { id };
    });
  }

  @Get('academic-years/:yearId/terms')
  @RequirePermission(VIEW)
  async terms(@Param('yearId') yearId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, yearId);
    return this.db.run(ctx, async (trx) => {
      const y = await trx
        .selectFrom('app.academic_year')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!y) throw notFound('Academic year');
      return trx
        .selectFrom('app.term')
        .select(['id', 'name', 'starts_on as startsOn', 'ends_on as endsOn'])
        .where('academic_year_id', '=', id)
        .orderBy('starts_on')
        .execute();
    });
  }

  @Post('terms')
  @RequirePermission(MANAGE)
  async createTerm(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(
      z.object({ academicYearId: uuid, name: text(60), startsOn: isoDate, endsOn: isoDate }),
      body,
    );
    if (b.endsOn < b.startsOn)
      throw badRequest('invalid_dates', 'The term must not end before it starts');
    return this.db.run(ctx, async (trx) => {
      const y = await trx
        .selectFrom('app.academic_year')
        .select(['starts_on', 'ends_on'])
        .where('id', '=', b.academicYearId)
        .executeTakeFirst();
      if (!y) throw notFound('Academic year');
      if (b.startsOn < y.starts_on || b.endsOn > y.ends_on)
        throw badRequest('outside_year', 'The term must fall within its academic year');
      const overlap = await trx
        .selectFrom('app.term')
        .select('name')
        .where('academic_year_id', '=', b.academicYearId)
        .where('starts_on', '<=', b.endsOn)
        .where('ends_on', '>=', b.startsOn)
        .executeTakeFirst();
      if (overlap) throw conflict('overlap', `This term overlaps ${overlap.name}`);
      const row = await trx
        .insertInto('app.term')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          academic_year_id: b.academicYearId,
          name: b.name,
          starts_on: b.startsOn,
          ends_on: b.endsOn,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'This year already has a term with this name');
          throw e;
        });
      await this.audit.record(trx, ctx, 'term.created', { type: 'term', id: row.id });
      return row;
    });
  }

  @Delete('terms/:termId')
  @HttpCode(204)
  @RequirePermission(MANAGE)
  async deleteTerm(@Param('termId') termId: string, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const id = parse(uuid, termId);
    await this.db.run(ctx, async (trx) => {
      const r = await trx.deleteFrom('app.term').where('id', '=', id).executeTakeFirst();
      if (!r.numDeletedRows) throw notFound('Term');
      await this.audit.record(trx, ctx, 'term.deleted', { type: 'term', id });
    });
  }

  // ---------------------------------------------------------------- holidays and working days

  @Get('holidays')
  @RequirePermission(VIEW)
  async holidays(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({ branchId: uuid.optional(), from: isoDate.optional(), to: isoDate.optional() }),
      q,
    );
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.holiday')
        .select([
          'id',
          'branch_id as branchId',
          'name',
          'kind',
          'starts_on as startsOn',
          'ends_on as endsOn',
        ])
        .orderBy('starts_on');
      if (f.branchId)
        query = query.where((eb) =>
          eb.or([eb('branch_id', '=', f.branchId!), eb('branch_id', 'is', null)]),
        );
      if (f.from) query = query.where('ends_on', '>=', f.from);
      if (f.to) query = query.where('starts_on', '<=', f.to);
      const rows = await query.limit(1000).execute();
      return rows.filter(
        (h) => this.authz.can(ctx, VIEW, h.branchId ? { branchId: h.branchId } : {}) || !h.branchId,
      );
    });
  }

  @Post('holidays')
  @RequirePermission(MANAGE)
  async createHoliday(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid.nullish(),
        name: text(120),
        kind: z.enum(['holiday', 'vacation', 'extra_working_day']).default('holiday'),
        startsOn: isoDate,
        endsOn: isoDate.optional(),
      }),
      body,
    );
    const endsOn = b.endsOn ?? b.startsOn;
    if (endsOn < b.startsOn)
      throw badRequest('invalid_dates', 'The end date is before the start date');
    if (Date.parse(endsOn) - Date.parse(b.startsOn) > 366 * 86_400_000)
      throw badRequest('invalid_dates', 'A holiday can be at most a year long');
    this.authz.authorize(ctx, MANAGE, b.branchId ? { branchId: b.branchId } : {});
    return this.db.run(ctx, async (trx) => {
      if (b.branchId) await this.branchExists(trx, b.branchId);
      const row = await trx
        .insertInto('app.holiday')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId ?? null,
          name: b.name,
          kind: b.kind,
          starts_on: b.startsOn,
          ends_on: endsOn,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'holiday.created',
        { type: 'holiday', id: row.id },
        { name: b.name },
      );
      return row;
    });
  }

  @Delete('holidays/:holidayId')
  @HttpCode(204)
  @RequirePermission(MANAGE)
  async deleteHoliday(@Param('holidayId') holidayId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, holidayId);
    await this.db.run(ctx, async (trx) => {
      const h = await trx
        .selectFrom('app.holiday')
        .select('branch_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!h) throw notFound('Holiday');
      this.authz.authorize(ctx, MANAGE, h.branch_id ? { branchId: h.branch_id } : {});
      await trx.deleteFrom('app.holiday').where('id', '=', id).execute();
      await this.audit.record(trx, ctx, 'holiday.deleted', { type: 'holiday', id });
    });
  }

  /** Working or not, day by day, with the reason (attendance and timetables use this). */
  @Get('calendar/days')
  @RequirePermission(VIEW)
  async days(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid, from: isoDate, to: isoDate }), q);
    if (f.to < f.from) throw badRequest('invalid_dates', '"to" is before "from"');
    if (Date.parse(f.to) - Date.parse(f.from) > 400 * 86_400_000)
      throw badRequest('invalid_dates', 'Ask for at most 400 days at a time');
    this.authz.authorize(ctx, VIEW, { branchId: f.branchId });
    return this.db.run(ctx, async (trx) => {
      const branch = await trx
        .selectFrom('app.branch')
        .select('working_days')
        .where('id', '=', f.branchId)
        .executeTakeFirst();
      if (!branch) throw notFound('Branch');
      const holidays = await trx
        .selectFrom('app.holiday')
        .select(['name', 'kind', 'starts_on', 'ends_on'])
        .where((eb) => eb.or([eb('branch_id', '=', f.branchId), eb('branch_id', 'is', null)]))
        .where('ends_on', '>=', f.from)
        .where('starts_on', '<=', f.to)
        .execute();
      const out: { date: string; working: boolean; reason: string | null }[] = [];
      for (let d = f.from; d <= f.to; d = addDays(d, 1)) {
        const on = holidays.filter((h) => h.starts_on <= d && h.ends_on >= d);
        const extra = on.find((h) => h.kind === 'extra_working_day');
        const off = on.find((h) => h.kind !== 'extra_working_day');
        if (off) out.push({ date: d, working: false, reason: off.name });
        else if (extra) out.push({ date: d, working: true, reason: extra.name });
        else if (!branch.working_days.includes(weekday(d)))
          out.push({ date: d, working: false, reason: 'weekly_off' });
        else out.push({ date: d, working: true, reason: null });
      }
      return out;
    });
  }

  // ---------------------------------------------------------------- rooms

  @Get('rooms')
  @RequirePermission(VIEW)
  async rooms(@Query('branchId') branchId: string | undefined, @Ctx() ctx: RequestContext) {
    const b = branchId ? parse(uuid, branchId) : undefined;
    return this.db.run(ctx, async (trx) => {
      let q = trx
        .selectFrom('app.room')
        .select(['id', 'branch_id as branchId', 'name', 'code', 'kind', 'capacity', 'archived_at'])
        .orderBy('name');
      if (b) q = q.where('branch_id', '=', b);
      const rows = await q.execute();
      return rows
        .filter((r) => this.authz.can(ctx, VIEW, { branchId: r.branchId }))
        .map(({ archived_at, ...r }) => ({ ...r, archived: !!archived_at }));
    });
  }

  @Post('rooms')
  @RequirePermission(MANAGE)
  async createRoom(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        name: text(80),
        code: optText(20),
        kind: z.enum(['classroom', 'lab', 'hall', 'other']).default('classroom'),
        capacity: z.number().int().min(1).max(10000).nullish(),
      }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.branchExists(trx, b.branchId);
      const row = await trx
        .insertInto('app.room')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          code: b.code,
          kind: b.kind,
          capacity: b.capacity ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'This branch already has a room with this name');
          throw e;
        });
      await this.audit.record(trx, ctx, 'room.created', { type: 'room', id: row.id });
      return row;
    });
  }

  @Patch('rooms/:roomId')
  @RequirePermission(MANAGE)
  async updateRoom(
    @Param('roomId') roomId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, roomId);
    const b = parse(
      z.object({
        name: text(80).optional(),
        code: optText(20).optional(),
        kind: z.enum(['classroom', 'lab', 'hall', 'other']).optional(),
        capacity: z.number().int().min(1).max(10000).nullish(),
        archived: z.boolean().optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const r = await trx
        .selectFrom('app.room')
        .select('branch_id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound('Room');
      this.authz.authorize(ctx, MANAGE, { branchId: r.branch_id });
      await trx
        .updateTable('app.room')
        .set({
          ...(b.name ? { name: b.name } : {}),
          ...(b.code !== undefined ? { code: b.code } : {}),
          ...(b.kind ? { kind: b.kind } : {}),
          ...(b.capacity !== undefined ? { capacity: b.capacity ?? null } : {}),
          ...(b.archived !== undefined ? { archived_at: b.archived ? new Date() : null } : {}),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'room.updated', { type: 'room', id });
      return { id };
    });
  }

  // ---------------------------------------------------------------- bell schedules and periods

  @Get('bell-schedules')
  @RequirePermission(VIEW)
  async schedules(@Query('branchId') branchId: string | undefined, @Ctx() ctx: RequestContext) {
    const b = branchId ? parse(uuid, branchId) : undefined;
    return this.db.run(ctx, async (trx) => {
      let q = trx
        .selectFrom('app.bell_schedule')
        .select(['id', 'branch_id', 'name', 'days'])
        .orderBy('name');
      if (b) q = q.where('branch_id', '=', b);
      const schedules = (await q.execute()).filter((s) =>
        this.authz.can(ctx, VIEW, { branchId: s.branch_id }),
      );
      const periods = schedules.length
        ? await trx
            .selectFrom('app.period')
            .select(['id', 'bell_schedule_id', 'position', 'name', 'kind', 'starts_at', 'ends_at'])
            .where(
              'bell_schedule_id',
              'in',
              schedules.map((s) => s.id),
            )
            .orderBy('position')
            .execute()
        : [];
      return schedules.map((s) => ({
        id: s.id,
        branchId: s.branch_id,
        name: s.name,
        days: s.days,
        periods: periods
          .filter((p) => p.bell_schedule_id === s.id)
          .map((p) => ({
            id: p.id,
            position: p.position,
            name: p.name,
            kind: p.kind,
            startsAt: p.starts_at.slice(0, 5),
            endsAt: p.ends_at.slice(0, 5),
            minutes: minutes(p.ends_at) - minutes(p.starts_at),
          })),
      }));
    });
  }

  @Post('bell-schedules')
  @RequirePermission(MANAGE)
  async createSchedule(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ branchId: uuid, name: text(80), days: weekdays.default([1, 2, 3, 4, 5]) }),
      body,
    );
    this.authz.authorize(ctx, MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.branchExists(trx, b.branchId);
      const row = await trx
        .insertInto('app.bell_schedule')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          days: b.days,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: { code?: string }) => {
          if (e.code === '23505')
            throw conflict('duplicate', 'This branch already has a bell schedule with this name');
          throw e;
        });
      await this.audit.record(trx, ctx, 'bell_schedule.created', {
        type: 'bell_schedule',
        id: row.id,
      });
      return row;
    });
  }

  @Patch('bell-schedules/:scheduleId')
  @RequirePermission(MANAGE)
  async updateSchedule(
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, scheduleId);
    const b = parse(z.object({ name: text(80).optional(), days: weekdays.optional() }), body);
    return this.db.run(ctx, async (trx) => {
      await this.schedule(ctx, trx, id);
      await trx
        .updateTable('app.bell_schedule')
        .set({ ...(b.name ? { name: b.name } : {}), ...(b.days ? { days: b.days } : {}) })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'bell_schedule.updated', { type: 'bell_schedule', id });
      return { id };
    });
  }

  @Delete('bell-schedules/:scheduleId')
  @HttpCode(204)
  @RequirePermission(MANAGE)
  async deleteSchedule(@Param('scheduleId') scheduleId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, scheduleId);
    await this.db.run(ctx, async (trx) => {
      await this.schedule(ctx, trx, id);
      const used = await trx
        .selectFrom('app.timetable_slot as s')
        .innerJoin('app.period as p', 'p.id', 's.period_id')
        .select('s.id')
        .where('p.bell_schedule_id', '=', id)
        .limit(1)
        .executeTakeFirst();
      if (used) throw conflict('schedule_in_use', 'This bell schedule is used in the timetable');
      await trx.deleteFrom('app.bell_schedule').where('id', '=', id).execute();
      await this.audit.record(trx, ctx, 'bell_schedule.deleted', { type: 'bell_schedule', id });
    });
  }

  /** Replaces a schedule's periods, in order. Periods may not overlap. */
  @Put('bell-schedules/:scheduleId/periods')
  @RequirePermission(MANAGE)
  async setPeriods(
    @Param('scheduleId') scheduleId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, scheduleId);
    const b = parse(periodsInput, body);
    const sorted = [...b.periods].sort((x, y) => minutes(x.startsAt) - minutes(y.startsAt));
    for (const [i, p] of sorted.entries()) {
      if (minutes(p.endsAt) <= minutes(p.startsAt))
        throw badRequest('invalid_period', `${p.name} must end after it starts`);
      const next = sorted[i + 1];
      if (next && minutes(next.startsAt) < minutes(p.endsAt))
        throw badRequest('overlap', `${p.name} overlaps ${next.name}`);
    }
    return this.db.run(ctx, async (trx) => {
      await this.schedule(ctx, trx, id);
      // Periods are updated in place by position, so timetable slots keep their period
      // (ADR 0008 §1). Removing a period that slots use is refused.
      const existing = await trx
        .selectFrom('app.period')
        .select(['id', 'position'])
        .where('bell_schedule_id', '=', id)
        .orderBy('position')
        .execute();
      for (const [i, p] of sorted.entries()) {
        const row = existing.find((e) => e.position === i + 1);
        const values = { name: p.name, kind: p.kind, starts_at: p.startsAt, ends_at: p.endsAt };
        if (row) await trx.updateTable('app.period').set(values).where('id', '=', row.id).execute();
        else
          await trx
            .insertInto('app.period')
            .values({
              tenant_id: requireTenant(ctx).tenantId,
              bell_schedule_id: id,
              position: i + 1,
              ...values,
            })
            .execute();
      }
      const removed = existing.filter((e) => e.position > sorted.length).map((e) => e.id);
      if (removed.length) {
        const used = await trx
          .selectFrom('app.timetable_slot')
          .select('id')
          .where('period_id', 'in', removed)
          .limit(1)
          .executeTakeFirst();
        if (used)
          throw conflict(
            'period_in_use',
            'A removed period is used in the timetable. Move those lessons first.',
          );
        await trx.deleteFrom('app.period').where('id', 'in', removed).execute();
      }
      await this.audit.record(
        trx,
        ctx,
        'bell_schedule.periods_set',
        { type: 'bell_schedule', id },
        { count: sorted.length },
      );
      return { id, periods: sorted.length };
    });
  }

  private async schedule(ctx: RequestContext, trx: TenantTrx, id: string) {
    const s = await trx
      .selectFrom('app.bell_schedule')
      .select('branch_id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('Bell schedule');
    this.authz.authorize(ctx, MANAGE, { branchId: s.branch_id });
    return s;
  }

  private async branchExists(trx: TenantTrx, id: string) {
    const b = await trx
      .selectFrom('app.branch')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!b) throw notFound('Branch');
  }

  private async noYearOverlap(
    trx: TenantTrx,
    startsOn: string,
    endsOn: string,
    except: string | null,
  ) {
    let q = trx
      .selectFrom('app.academic_year')
      .select('name')
      .where('starts_on', '<', endsOn)
      .where('ends_on', '>', startsOn);
    if (except) q = q.where('id', '<>', except);
    const clash = await q.executeTakeFirst();
    if (clash) throw conflict('overlap', `These dates overlap ${clash.name}`);
  }
}
