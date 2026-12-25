import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import type { AudienceKind, CalendarEventKind } from '@edusaas/db';
import { type Audience, ptmSlots } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { isoDate } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import type { GroupTree } from '../org/group-tree';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { AudienceService, type Place } from './audience.service';
import { audienceSchema, isoDateTime, placeSchema } from './comms-common';

const VIEW = 'notices.view';
const MANAGE = 'events.manage';
const CANCEL_BEFORE_MS = 2 * 3600_000;

type EventRow = {
  id: string;
  kind: CalendarEventKind;
  title: string;
  description: string | null;
  location: string | null;
  branch_id: string | null;
  group_id: string | null;
  audience: AudienceKind[];
  starts_at: Date;
  ends_at: Date;
  all_day: boolean;
  slot_minutes: number | null;
  cancelled_at: Date | null;
};

/**
 * The event calendar and PTM scheduling (ADR 0011 §7). Events use the shared audience
 * model; the calendar also shows holidays (Phase 5) and dated exam papers (Phase 7).
 * A PTM gets slots per taking-part teacher; a parent books one slot per teacher per
 * child with one conditional update, so two parents never hold the same slot.
 */
@Controller('v1')
export class EventsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly audience: AudienceService,
    private readonly notifications: NotificationsService,
  ) {}

  private place(e: Pick<EventRow, 'branch_id' | 'group_id'>): Place {
    return { branchId: e.branch_id, groupId: e.group_id };
  }

  private visible(ctx: RequestContext, tree: GroupTree, e: EventRow) {
    return this.audience.canSee(
      ctx,
      tree,
      { ...this.place(e), audience: e.audience as Audience[] },
      VIEW,
      MANAGE,
    );
  }

  private canManage(ctx: RequestContext, tree: GroupTree, e: EventRow) {
    return this.audience.canPost(ctx, tree, this.place(e), MANAGE);
  }

  private view(ctx: RequestContext, tree: GroupTree, e: EventRow) {
    return {
      id: e.id,
      kind: e.kind,
      title: e.title,
      description: e.description,
      location: e.location,
      branchId: e.branch_id,
      groupId: e.group_id,
      place: e.group_id ? tree.displayName(e.group_id) : null,
      audience: e.audience,
      startsAt: e.starts_at,
      endsAt: e.ends_at,
      allDay: e.all_day,
      slotMinutes: e.slot_minutes,
      cancelled: !!e.cancelled_at,
      canManage: this.canManage(ctx, tree, e),
    };
  }

  @Get('events')
  @RequirePermission(VIEW)
  async list(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ from: isoDate, to: isoDate }), query);
    if (q.to < q.from) throw badRequest('bad_range', 'The end is before the start');
    const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000;
    if (days > 100) throw badRequest('range_too_long', 'Ask for up to 100 days at a time');
    const tz = requireTenant(ctx).timezone;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const { rows } = await sql<EventRow>`
        select * from app.calendar_event
        where cancelled_at is null
          and starts_at < ((${q.to}::date + 1)::timestamp at time zone ${tz})
          and ends_at > (${q.from}::date::timestamp at time zone ${tz})
        order by starts_at limit 500`.execute(trx);
      const events = rows
        .filter((e) => this.visible(ctx, tree, e))
        .map((e) => this.view(ctx, tree, e));

      const holidays = await trx
        .selectFrom('app.holiday')
        .select([
          'id',
          'name',
          'kind',
          'branch_id',
          sql<string>`to_char(starts_on, 'YYYY-MM-DD')`.as('from'),
          sql<string>`to_char(ends_on, 'YYYY-MM-DD')`.as('to'),
        ])
        .where('starts_on', '<=', q.to)
        .where('ends_on', '>=', q.from)
        .orderBy('starts_on')
        .execute();
      const s = requireMember(ctx).subject;
      const myBranches = new Set(
        [...s.enrolledGroupIds, ...s.childGroupIds]
          .map((g) => tree.get(g)?.branch_id)
          .filter(Boolean),
      );
      const shownHolidays = holidays.filter(
        (h) =>
          !h.branch_id ||
          myBranches.has(h.branch_id) ||
          this.authz.can(ctx, VIEW, {
            branchId: h.branch_id,
            studentId: '00000000-0000-0000-0000-000000000000',
          }),
      );

      let exams: {
        id: string;
        title: string;
        subject: string;
        date: string;
        start: string | null;
        end: string | null;
        groupId: string;
      }[] = [];
      if (this.authz.holdsAnywhere(ctx, 'assessments.view')) {
        const papers = await trx
          .selectFrom('app.assessment_component as c')
          .innerJoin('app.assessment as a', 'a.id', 'c.assessment_id')
          .innerJoin('app.subject as sub', 'sub.id', 'c.subject_id')
          .select([
            'c.id',
            'a.name as title',
            'sub.name as subject',
            'a.group_id',
            sql<string>`to_char(c.exam_date, 'YYYY-MM-DD')`.as('date'),
            sql<string | null>`to_char(c.starts_at, 'HH24:MI')`.as('start'),
            sql<string | null>`to_char(c.ends_at, 'HH24:MI')`.as('end'),
          ])
          .where('c.exam_date', '>=', q.from)
          .where('c.exam_date', '<=', q.to)
          .orderBy('c.exam_date')
          .limit(500)
          .execute();
        exams = papers
          .filter(
            (p) =>
              tree.get(p.group_id) &&
              tree
                .descendants(p.group_id)
                .some((g) => this.authz.can(ctx, 'assessments.view', tree.target(g))),
          )
          .map((p) => ({
            id: p.id,
            title: p.title,
            subject: p.subject,
            date: p.date,
            start: p.start,
            end: p.end,
            groupId: p.group_id,
          }));
      }
      return {
        timezone: tz,
        events,
        holidays: shownHolidays.map((h) => ({
          id: h.id,
          name: h.name,
          kind: h.kind,
          from: h.from,
          to: h.to,
        })),
        exams,
        canCreate: this.authz.holdsAnywhere(ctx, MANAGE),
      };
    });
  }

  @Post('events')
  @RequirePermission(MANAGE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        kind: z.enum(['event', 'exam', 'ptm', 'holiday', 'other']).default('event'),
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().max(5000).optional(),
        location: z.string().trim().max(200).optional(),
        ...placeSchema,
        audience: audienceSchema,
        startsAt: isoDateTime,
        endsAt: isoDateTime,
        allDay: z.boolean().default(false),
        slotMinutes: z.number().int().min(5).max(120).optional(),
      }),
      body,
    );
    const starts = new Date(b.startsAt);
    const ends = new Date(b.endsAt);
    if (ends <= starts) throw badRequest('bad_range', 'The end must be after the start');
    if (ends.getTime() - starts.getTime() > 31 * 86_400_000)
      throw badRequest('too_long', 'Events can last up to 31 days');
    if (b.kind === 'ptm' && !b.slotMinutes)
      throw badRequest('slot_minutes', 'Choose how long each meeting is');
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const place = this.audience.resolvePlace(tree, {
        branchId: b.branchId ?? null,
        groupId: b.groupId ?? null,
      });
      this.audience.assertCanPost(ctx, tree, place, MANAGE);
      const row = await trx
        .insertInto('app.calendar_event')
        .values({
          tenant_id: tenantId,
          kind: b.kind,
          title: b.title,
          description: b.description ?? null,
          location: b.location ?? null,
          branch_id: place.branchId,
          group_id: place.groupId,
          audience: b.kind === 'ptm' ? ['parents', 'staff'] : (b.audience as AudienceKind[]),
          starts_at: starts,
          ends_at: ends,
          all_day: b.allDay,
          slot_minutes: b.kind === 'ptm' ? b.slotMinutes! : null,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'event.created',
        { type: 'calendar_event', id: row.id },
        { kind: b.kind },
      );
      return { id: row.id };
    });
  }

  private async loadEvent(trx: TenantTrx, id: string) {
    return trx
      .selectFrom('app.calendar_event')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst() as Promise<EventRow | undefined>;
  }

  @Get('events/:eventId')
  @RequirePermission(VIEW)
  async get(@Param('eventId') eventId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, eventId);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const e = await this.loadEvent(trx, id);
      if (!e || !this.visible(ctx, tree, e)) throw notFound('Event');
      const out = this.view(ctx, tree, e);
      if (e.kind !== 'ptm') return { ...out, ptm: null };
      const manage = out.canManage;
      const slots = await trx
        .selectFrom('app.ptm_slot as p')
        .leftJoin('app.student as s', 's.id', 'p.student_id')
        .select([
          'p.id',
          'p.staff_membership_id',
          'p.starts_at',
          'p.ends_at',
          'p.student_id',
          'p.booked_by_membership_id',
          's.full_name as student',
        ])
        .where('p.event_id', '=', id)
        .orderBy('p.starts_at')
        .execute();
      const staffIds = [...new Set(slots.map((s) => s.staff_membership_id))];
      const names = staffIds.length
        ? new Map(
            (
              await trx
                .selectFrom('app.membership as m')
                .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
                .leftJoin('app.staff as st', 'st.membership_id', 'm.id')
                .select(['m.id', sql<string>`coalesce(st.full_name, u.display_name)`.as('name')])
                .where('m.id', 'in', staffIds)
                .execute()
            ).map((r) => [r.id, r.name]),
          )
        : new Map<string, string>();
      // A parent sees the teachers of their own children who take part.
      const children = requireMember(ctx).subject.childStudentIds;
      const kids = children.length
        ? await trx
            .selectFrom('app.student')
            .select(['id', 'full_name', 'group_id'])
            .where('id', 'in', [...children])
            .execute()
        : [];
      const kidTeachers = new Map<string, string[]>();
      for (const k of kids) {
        const t = await this.audience.teachersOf(trx, tree, k.group_id);
        kidTeachers.set(
          k.id,
          t.map((x) => x.membershipId).filter((m) => staffIds.includes(m)),
        );
      }
      const visibleStaff = manage
        ? staffIds
        : [...new Set([...kidTeachers.values()].flat().concat(staffIds.filter((s) => s === me)))];
      return {
        ...out,
        ptm: {
          teachers: visibleStaff.map((staffId) => ({
            membershipId: staffId,
            name: names.get(staffId) ?? '',
            slots: slots
              .filter((s) => s.staff_membership_id === staffId)
              .map((s) => ({
                id: s.id,
                startsAt: s.starts_at,
                endsAt: s.ends_at,
                booked: !!s.student_id,
                mine: s.booked_by_membership_id === me,
                // Names are shown to the organiser, the teacher and the booking parent only.
                student:
                  manage || staffId === me || s.booked_by_membership_id === me ? s.student : null,
                studentId: s.booked_by_membership_id === me ? s.student_id : null,
              })),
          })),
          children: kids.map((k) => ({
            id: k.id,
            name: k.full_name,
            teacherIds: kidTeachers.get(k.id) ?? [],
          })),
        },
      };
    });
  }

  @Post('events/:eventId/cancel')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  async cancel(@Param('eventId') eventId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, eventId);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const e = await this.loadEvent(trx, id);
      if (!e || !this.visible(ctx, tree, e)) throw notFound('Event');
      if (!this.canManage(ctx, tree, e)) throw forbidden();
      await trx
        .updateTable('app.calendar_event')
        .set({ cancelled_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'event.cancelled', { type: 'calendar_event', id });
      return { cancelled: true };
    });
  }

  /** Adds taking-part teachers to a PTM and makes their slots. */
  @Post('events/:eventId/ptm-teachers')
  @RequirePermission(MANAGE)
  async addTeachers(
    @Param('eventId') eventId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, eventId);
    const b = parse(z.object({ membershipIds: z.array(uuid).min(1).max(100) }), body);
    const tenantId = requireTenant(ctx).tenantId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const e = await this.loadEvent(trx, id);
      if (!e || !this.visible(ctx, tree, e)) throw notFound('Event');
      if (!this.canManage(ctx, tree, e)) throw forbidden();
      if (e.kind !== 'ptm' || !e.slot_minutes)
        throw badRequest('not_ptm', 'This event is not a PTM');
      const members = await trx
        .selectFrom('app.membership')
        .select('id')
        .where('id', 'in', b.membershipIds)
        .where('status', '=', 'active')
        .execute();
      if (members.length !== new Set(b.membershipIds).size)
        throw badRequest('unknown_member', 'Someone in the list is not an active member');
      const slots = ptmSlots(e.starts_at, e.ends_at, e.slot_minutes);
      const rows = members.flatMap((m) =>
        slots.map((s) => ({
          tenant_id: tenantId,
          event_id: id,
          staff_membership_id: m.id,
          starts_at: s.start,
          ends_at: s.end,
        })),
      );
      if (rows.length)
        await trx
          .insertInto('app.ptm_slot')
          .values(rows)
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'event_id', 'staff_membership_id', 'starts_at']).doNothing(),
          )
          .execute();
      return { teachers: members.length, slotsPerTeacher: slots.length };
    });
  }

  @Post('ptm-slots/:ptmSlotId/book')
  @HttpCode(200)
  @RequirePermission(VIEW)
  async book(
    @Param('ptmSlotId') ptmSlotId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, ptmSlotId);
    const b = parse(z.object({ studentId: uuid }), body);
    const me = requireMember(ctx).membershipId;
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const slot = await trx
        .selectFrom('app.ptm_slot')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!slot) throw notFound('Slot');
      const tree = await this.people.tree(ctx, trx);
      const e = await this.loadEvent(trx, slot.event_id);
      if (!e || e.cancelled_at || !this.visible(ctx, tree, e)) throw notFound('Slot');
      if (!requireMember(ctx).subject.childStudentIds.includes(b.studentId))
        throw forbidden('Book for your own child');
      if (slot.starts_at.getTime() - Date.now() < CANCEL_BEFORE_MS)
        throw conflict('too_late', 'Slots close 2 hours before they start');
      const child = await trx
        .selectFrom('app.student')
        .select(['group_id', 'full_name'])
        .where('id', '=', b.studentId)
        .executeTakeFirstOrThrow();
      if (e.group_id && !tree.descendants(e.group_id).includes(child.group_id))
        throw badRequest('not_for_class', 'This PTM is for another class');
      if (e.branch_id && tree.get(child.group_id)?.branch_id !== e.branch_id)
        throw badRequest('not_for_class', 'This PTM is for another branch');
      const teachers = await this.audience.teachersOf(trx, tree, child.group_id);
      if (!teachers.some((t) => t.membershipId === slot.staff_membership_id))
        throw badRequest('not_a_teacher', "This teacher does not teach your child's class");
      let taken;
      try {
        taken = await trx
          .updateTable('app.ptm_slot')
          .set({ student_id: b.studentId, booked_by_membership_id: me, booked_at: new Date() })
          .where('id', '=', id)
          .where('student_id', 'is', null)
          .returning('id')
          .executeTakeFirst();
      } catch (err) {
        if ((err as { code?: string }).code === '23505')
          throw conflict(
            'already_booked',
            'You already have a slot with this teacher for this child',
          );
        throw err;
      }
      if (!taken)
        throw conflict('slot_taken', 'Someone has just booked this slot. Choose another.');
      const teacher = teachers.find((t) => t.membershipId === slot.staff_membership_id)!;
      const time = new Intl.DateTimeFormat('en-GB', {
        timeZone: tenant.timezone,
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(slot.starts_at);
      await this.notifications.queueForMembers(trx, tenant.tenantId, [
        {
          membershipId: me,
          studentId: b.studentId,
          kind: 'ptm_booked',
          params: {
            organisation: tenant.name,
            teacher: teacher.name,
            student: child.full_name.split(/\s+/)[0] ?? '',
            time,
            eventId: e.id,
          },
          dedupeKey: `ptm:${id}:${b.studentId}`,
          channels: ['in_app', 'push'],
        },
      ]);
      return { id, startsAt: slot.starts_at, teacher: teacher.name };
    });
    this.notifications.kick(tenant.tenantId);
    return out;
  }

  @Post('ptm-slots/:ptmSlotId/cancel')
  @HttpCode(200)
  @RequirePermission(VIEW)
  async cancelSlot(@Param('ptmSlotId') ptmSlotId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, ptmSlotId);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const slot = await trx
        .selectFrom('app.ptm_slot')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!slot) throw notFound('Slot');
      const tree = await this.people.tree(ctx, trx);
      const e = await this.loadEvent(trx, slot.event_id);
      if (!e || !this.visible(ctx, tree, e)) throw notFound('Slot');
      const organiser = this.canManage(ctx, tree, e);
      if (slot.booked_by_membership_id !== me && !organiser) throw forbidden();
      if (!organiser && slot.starts_at.getTime() - Date.now() < CANCEL_BEFORE_MS)
        throw conflict('too_late', 'Bookings can be cancelled up to 2 hours before');
      await trx
        .updateTable('app.ptm_slot')
        .set({
          student_id: null,
          booked_by_membership_id: null,
          booked_at: null,
          reminded_at: null,
        })
        .where('id', '=', id)
        .execute();
      return { cancelled: true };
    });
  }
}
