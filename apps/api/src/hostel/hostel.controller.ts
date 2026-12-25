import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { localDate } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, phone, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { FeesService } from '../fees/fees.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const H = { VIEW: 'hostel.view', MANAGE: 'hostel.manage' } as const;
const minor = z.number().int().min(0).max(1_000_000_000);
const session = z.enum(['morning', 'night']);

type HostelRow = {
  id: string;
  branch_id: string;
  name: string;
  kind: 'boys' | 'girls' | 'mixed';
  warden_staff_id: string | null;
  archived_at: Date | null;
};

const hostelView = (h: HostelRow) => ({
  id: h.id,
  branchId: h.branch_id,
  name: h.name,
  kind: h.kind,
  wardenStaffId: h.warden_staff_id,
  archived: !!h.archived_at,
});

/** Hostel (ADR 0014 section 4). */
@Controller('v1/hostel')
export class HostelController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly fees: FeesService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------- hostels, rooms, beds

  @Get('hostels')
  @RequirePermission(H.MANAGE)
  async hostels(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = (
        await trx.selectFrom('app.hostel').selectAll().orderBy('name').execute()
      ).filter((h) => this.authz.can(ctx, H.MANAGE, { branchId: h.branch_id }));
      const ids = rows.map((h) => h.id);
      const beds = ids.length
        ? await trx
            .selectFrom('app.hostel_bed as b')
            .innerJoin('app.hostel_room as r', 'r.id', 'b.room_id')
            .leftJoin('app.hostel_allocation as a', (j) =>
              j.onRef('a.bed_id', '=', 'b.id').on('a.ends_on', 'is', null),
            )
            .select(['r.hostel_id', 'a.id as allocation_id'])
            .where('r.hostel_id', 'in', ids)
            .where('b.archived_at', 'is', null)
            .where('r.archived_at', 'is', null)
            .execute()
        : [];
      return {
        hostels: rows.map((h) => {
          const mine = beds.filter((b) => b.hostel_id === h.id);
          return {
            ...hostelView(h),
            beds: mine.length,
            occupied: mine.filter((b) => b.allocation_id).length,
          };
        }),
      };
    });
  }

  @Post('hostels')
  @RequirePermission(H.MANAGE)
  async createHostel(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(hostelBody, body);
    this.authz.authorize(ctx, H.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.checkWarden(trx, b.wardenStaffId ?? null);
      const h = await trx
        .insertInto('app.hostel')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          kind: b.kind,
          warden_staff_id: b.wardenStaffId ?? null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('hostel_exists', 'A hostel with this name already exists in the branch'));
      await this.audit.record(
        trx,
        ctx,
        'hostel.created',
        { type: 'hostel', id: h.id },
        {
          name: h.name,
        },
      );
      return { hostel: hostelView(h) };
    });
  }

  @Put('hostels/:hostelId')
  @RequirePermission(H.MANAGE)
  async updateHostel(
    @Param('hostelId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const hostelId = parse(uuid, id);
    const b = parse(
      hostelBody.omit({ branchId: true }).safeExtend({ archived: z.boolean().default(false) }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      await this.checkWarden(trx, b.wardenStaffId ?? null);
      if (b.archived && !h.archived_at) {
        const live = await trx
          .selectFrom('app.hostel_allocation')
          .select('id')
          .where('hostel_id', '=', h.id)
          .where('ends_on', 'is', null)
          .executeTakeFirst();
        if (live)
          throw conflict('hostel_occupied', 'End the allocations before archiving the hostel');
      }
      const row = await trx
        .updateTable('app.hostel')
        .set({
          name: b.name,
          kind: b.kind,
          warden_staff_id: b.wardenStaffId ?? null,
          archived_at: b.archived ? (h.archived_at ?? new Date()) : null,
        })
        .where('id', '=', h.id)
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('hostel_exists', 'A hostel with this name already exists in the branch'));
      await this.audit.record(trx, ctx, 'hostel.updated', { type: 'hostel', id: h.id }, b);
      return { hostel: hostelView(row) };
    });
  }

  /** Rooms with their beds and who is in each. */
  @Get('hostels/:hostelId')
  @RequirePermission(H.MANAGE)
  async getHostel(@Param('hostelId') id: string, @Ctx() ctx: RequestContext) {
    const hostelId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      const rooms = await trx
        .selectFrom('app.hostel_room')
        .selectAll()
        .where('hostel_id', '=', h.id)
        .orderBy('name')
        .execute();
      const beds = rooms.length
        ? await trx
            .selectFrom('app.hostel_bed as b')
            .leftJoin('app.hostel_allocation as a', (j) =>
              j.onRef('a.bed_id', '=', 'b.id').on('a.ends_on', 'is', null),
            )
            .leftJoin('app.student as s', 's.id', 'a.student_id')
            .select([
              'b.id',
              'b.room_id',
              'b.label',
              'b.archived_at',
              'a.id as allocation_id',
              'a.student_id',
              'a.starts_on',
              's.full_name',
            ])
            .where(
              'b.room_id',
              'in',
              rooms.map((r) => r.id),
            )
            .orderBy('b.label')
            .execute()
        : [];
      return {
        hostel: hostelView(h),
        rooms: rooms.map((r) => ({
          id: r.id,
          name: r.name,
          floor: r.floor,
          feeMinor: Number(r.fee_minor),
          archived: !!r.archived_at,
          beds: beds
            .filter((b) => b.room_id === r.id)
            .map((b) => ({
              id: b.id,
              label: b.label,
              archived: !!b.archived_at,
              occupant: b.allocation_id
                ? {
                    allocationId: b.allocation_id,
                    studentId: b.student_id!,
                    name: b.full_name!,
                    since: b.starts_on!,
                  }
                : null,
            })),
        })),
      };
    });
  }

  @Post('hostels/:hostelId/rooms')
  @RequirePermission(H.MANAGE)
  async addRoom(@Param('hostelId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const hostelId = parse(uuid, id);
    const b = parse(
      z.object({
        name: text(40),
        floor: optText(20),
        feeMinor: minor.default(0),
        beds: z.number().int().min(1).max(40),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      const tenantId = requireTenant(ctx).tenantId;
      const room = await trx
        .insertInto('app.hostel_room')
        .values({
          tenant_id: tenantId,
          hostel_id: h.id,
          name: b.name,
          floor: b.floor,
          fee_minor: b.feeMinor,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(dup('room_exists', 'A room with this name already exists in the hostel'));
      await trx
        .insertInto('app.hostel_bed')
        .values(
          Array.from({ length: b.beds }, (_, i) => ({
            tenant_id: tenantId,
            room_id: room.id,
            label: String.fromCharCode(65 + (i % 26)) + (i >= 26 ? String(Math.floor(i / 26)) : ''),
          })),
        )
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hostel.room_added',
        { type: 'hostel', id: h.id },
        {
          room: b.name,
          beds: b.beds,
        },
      );
      return { roomId: room.id };
    });
  }

  @Put('rooms/:roomId')
  @RequirePermission(H.MANAGE)
  async updateRoom(@Param('roomId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const roomId = parse(uuid, id);
    const b = parse(
      z.object({
        name: text(40),
        floor: optText(20),
        feeMinor: minor,
        addBeds: z.number().int().min(0).max(40).default(0),
        archived: z.boolean().default(false),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const room = await trx
        .selectFrom('app.hostel_room')
        .selectAll()
        .where('id', '=', roomId)
        .executeTakeFirst();
      if (!room) throw notFound('Room');
      await this.hostel(ctx, trx, room.hostel_id);
      if (b.archived) {
        const live = await trx
          .selectFrom('app.hostel_allocation as a')
          .innerJoin('app.hostel_bed as bd', 'bd.id', 'a.bed_id')
          .select('a.id')
          .where('bd.room_id', '=', roomId)
          .where('a.ends_on', 'is', null)
          .executeTakeFirst();
        if (live)
          throw conflict('room_occupied', 'Move the students out before archiving the room');
      }
      await trx
        .updateTable('app.hostel_room')
        .set({
          name: b.name,
          floor: b.floor,
          fee_minor: b.feeMinor,
          archived_at: b.archived ? (room.archived_at ?? new Date()) : null,
        })
        .where('id', '=', roomId)
        .execute()
        .catch(dup('room_exists', 'A room with this name already exists in the hostel'));
      if (b.addBeds) {
        const existing = await trx
          .selectFrom('app.hostel_bed')
          .select('label')
          .where('room_id', '=', roomId)
          .execute();
        const taken = new Set(existing.map((e) => e.label));
        const labels: string[] = [];
        for (let i = 1; labels.length < b.addBeds; i++)
          if (!taken.has(`B${i}`)) labels.push(`B${i}`);
        await trx
          .insertInto('app.hostel_bed')
          .values(
            labels.map((label) => ({
              tenant_id: requireTenant(ctx).tenantId,
              room_id: roomId,
              label,
            })),
          )
          .execute();
      }
      await this.audit.record(
        trx,
        ctx,
        'hostel.room_updated',
        { type: 'hostel_room', id: roomId },
        b,
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- allocation

  @Post('allocations')
  @RequirePermission(H.MANAGE)
  async allocate(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ studentId: uuid, bedId: uuid, startsOn: isoDate }), body);
    return this.db.run(ctx, async (trx) => {
      const bed = await trx
        .selectFrom('app.hostel_bed as b')
        .innerJoin('app.hostel_room as r', 'r.id', 'b.room_id')
        .select(['b.id', 'b.archived_at', 'r.hostel_id', 'r.archived_at as room_archived'])
        .where('b.id', '=', b.bedId)
        .executeTakeFirst();
      if (!bed) throw notFound('Bed');
      const h = await this.hostel(ctx, trx, bed.hostel_id);
      if (bed.archived_at || bed.room_archived || h.archived_at)
        throw conflict('bed_archived', 'This bed is not in use');
      const { student } = await this.people.student(ctx, trx, b.studentId, 'students.view');
      if (student.branch_id !== h.branch_id)
        throw badRequest('other_branch', 'The student belongs to another branch');
      const prior = await trx
        .selectFrom('app.hostel_allocation')
        .select(['id', 'starts_on', 'bed_id'])
        .where('student_id', '=', b.studentId)
        .where('ends_on', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (prior) {
        if (prior.bed_id === b.bedId) throw conflict('already_there', 'The student is in this bed');
        if (prior.starts_on >= b.startsOn)
          throw conflict('allocation_overlap', 'The student already has a bed from that date');
        await trx
          .updateTable('app.hostel_allocation')
          .set({ ends_on: dayBefore(b.startsOn), end_reason: 'Moved' })
          .where('id', '=', prior.id)
          .execute();
      }
      const a = await trx
        .insertInto('app.hostel_allocation')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          hostel_id: h.id,
          bed_id: b.bedId,
          student_id: b.studentId,
          starts_on: b.startsOn,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch(dup('bed_taken', 'Someone already has this bed'));
      await this.audit.record(
        trx,
        ctx,
        'hostel.allocated',
        { type: 'student', id: b.studentId },
        {
          hostelId: h.id,
          bedId: b.bedId,
          startsOn: b.startsOn,
          replaced: prior?.id ?? null,
        },
      );
      return { allocationId: a.id };
    });
  }

  @Post('allocations/:allocationId/end')
  @RequirePermission(H.MANAGE)
  @HttpCode(200)
  async endAllocation(
    @Param('allocationId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const allocationId = parse(uuid, id);
    const b = parse(z.object({ endsOn: isoDate, reason: optText(200) }), body);
    return this.db.run(ctx, async (trx) => {
      const a = await trx
        .selectFrom('app.hostel_allocation')
        .selectAll()
        .where('id', '=', allocationId)
        .forUpdate()
        .executeTakeFirst();
      if (!a) throw notFound('Allocation');
      await this.hostel(ctx, trx, a.hostel_id);
      if (a.ends_on) throw conflict('already_ended', 'This allocation has already ended');
      if (b.endsOn < a.starts_on)
        throw badRequest('before_start', 'The end date is before it started');
      await trx
        .updateTable('app.hostel_allocation')
        .set({ ends_on: b.endsOn, end_reason: b.reason })
        .where('id', '=', allocationId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hostel.vacated',
        { type: 'student', id: a.student_id },
        {
          hostelId: a.hostel_id,
          endsOn: b.endsOn,
        },
      );
      return { ok: true };
    });
  }

  /** One invoice per active allocation for a period, at the room's fee; billing again skips. */
  @Post('hostels/:hostelId/bill')
  @RequirePermission(H.MANAGE)
  @HttpCode(200)
  async bill(@Param('hostelId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const hostelId = parse(uuid, id);
    const b = parse(z.object({ periodLabel: text(40), dueOn: isoDate }), body);
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId, true);
      const rows = await trx
        .selectFrom('app.hostel_allocation as a')
        .innerJoin('app.hostel_bed as bd', 'bd.id', 'a.bed_id')
        .innerJoin('app.hostel_room as r', 'r.id', 'bd.room_id')
        .innerJoin('app.student as s', 's.id', 'a.student_id')
        .leftJoin('app.hostel_charge as c', (j) =>
          j.onRef('c.allocation_id', '=', 'a.id').on('c.period_label', '=', b.periodLabel),
        )
        .select([
          'a.id',
          'a.student_id',
          's.branch_id',
          'r.fee_minor',
          'r.name as room',
          'c.invoice_id',
        ])
        .where('a.hostel_id', '=', h.id)
        .where('a.ends_on', 'is', null)
        .where('s.status', '=', 'active')
        .execute();
      let created = 0;
      let skipped = 0;
      let totalMinor = 0;
      for (const a of rows) {
        const amount = Number(a.fee_minor);
        if (a.invoice_id || amount <= 0) {
          skipped++;
          continue;
        }
        const invoiceId = await this.fees.addModuleCharge(trx, ctx, 'Hostel', {
          studentId: a.student_id,
          branchId: a.branch_id,
          title: `Hostel: ${h.name}, room ${a.room} (${b.periodLabel})`.slice(0, 200),
          amountMinor: amount,
          dueOn: b.dueOn,
        });
        await trx
          .insertInto('app.hostel_charge')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            allocation_id: a.id,
            period_label: b.periodLabel,
            invoice_id: invoiceId,
          })
          .execute();
        created++;
        totalMinor += amount;
      }
      await this.audit.record(
        trx,
        ctx,
        'hostel.billed',
        { type: 'hostel', id: h.id },
        {
          periodLabel: b.periodLabel,
          created,
          skipped,
          totalMinor,
        },
      );
      return { created, skipped, totalMinor };
    });
  }

  // ---------------------------------------------------------------- roll call

  @Get('hostels/:hostelId/roll')
  @RequirePermission(H.MANAGE)
  async roll(
    @Param('hostelId') id: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const hostelId = parse(uuid, id);
    const f = parse(z.object({ date: isoDate.optional(), session: session.default('night') }), q);
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      const date = f.date ?? localDate(new Date(), requireTenant(ctx).timezone);
      const residents = await this.residents(trx, h.id, date);
      const call = await trx
        .selectFrom('app.hostel_roll_call')
        .selectAll()
        .where('hostel_id', '=', h.id)
        .where('on_date', '=', date)
        .where('session', '=', f.session)
        .executeTakeFirst();
      const entries = call
        ? await trx
            .selectFrom('app.hostel_roll_entry')
            .selectAll()
            .where('roll_call_id', '=', call.id)
            .execute()
        : [];
      return {
        date,
        session: f.session,
        takenAt: call?.taken_at.toISOString() ?? null,
        residents: residents.map((r) => {
          const e = entries.find((x) => x.student_id === r.student_id);
          return {
            studentId: r.student_id,
            name: r.full_name,
            room: r.room,
            bed: r.bed,
            status: e?.status ?? null,
            note: e?.note ?? null,
          };
        }),
      };
    });
  }

  /** Saves a roll call; a student newly marked absent notifies their family once. */
  @Put('hostels/:hostelId/roll')
  @RequirePermission(H.MANAGE)
  async saveRoll(@Param('hostelId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const hostelId = parse(uuid, id);
    const b = parse(
      z.object({
        date: isoDate,
        session,
        entries: z
          .array(
            z.object({
              studentId: uuid,
              status: z.enum(['present', 'absent', 'leave']),
              note: optText(300),
            }),
          )
          .min(1)
          .max(2000),
      }),
      body,
    );
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      if (b.date > localDate(new Date(), tenant.timezone))
        throw badRequest('future_date', 'A roll call cannot be taken ahead of the day');
      const residents = new Set((await this.residents(trx, h.id, b.date)).map((r) => r.student_id));
      const outside = b.entries.filter((e) => !residents.has(e.studentId)).map((e) => e.studentId);
      if (outside.length)
        throw badRequest('not_resident', 'Some students do not live in this hostel');
      const call = await trx
        .insertInto('app.hostel_roll_call')
        .values({
          tenant_id: tenant.tenantId,
          hostel_id: h.id,
          on_date: b.date,
          session: b.session,
          taken_by_user_id: requireSession(ctx).userId,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'hostel_id', 'on_date', 'session']).doUpdateSet({
            taken_by_user_id: requireSession(ctx).userId,
            taken_at: new Date(),
          }),
        )
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.hostel_roll_entry')
        .values(
          b.entries.map((e) => ({
            tenant_id: tenant.tenantId,
            roll_call_id: call.id,
            student_id: e.studentId,
            status: e.status,
            note: e.note,
          })),
        )
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'roll_call_id', 'student_id']).doUpdateSet((eb) => ({
            status: eb.ref('excluded.status'),
            note: eb.ref('excluded.note'),
          })),
        )
        .execute();
      const absent = b.entries.filter((e) => e.status === 'absent');
      const alerts = await this.notifications.queueForGuardians(
        trx,
        tenant.tenantId,
        absent.map((e) => ({
          studentId: e.studentId,
          kind: 'hostel_absent' as const,
          params: { org: tenant.name, hostel: h.name, session: b.session, date: b.date },
          dedupeKey: `hostel_absent:${call.id}:${e.studentId}`,
          channels: ['in_app', 'push'] as const,
        })),
      );
      await this.audit.record(
        trx,
        ctx,
        'hostel.roll_call',
        { type: 'hostel', id: h.id },
        {
          date: b.date,
          session: b.session,
          present: b.entries.filter((e) => e.status === 'present').length,
          absent: absent.length,
        },
      );
      return { rollCallId: call.id, absent: absent.length, alerts };
    });
    if (out.alerts) this.notifications.kick(tenant.tenantId);
    return { rollCallId: out.rollCallId, absent: out.absent };
  }

  // ---------------------------------------------------------------- visitors (on the visitor log)

  @Get('hostels/:hostelId/visitors')
  @RequirePermission(H.MANAGE)
  async visitors(
    @Param('hostelId') id: string,
    @Query() q: Record<string, string>,
    @Ctx() ctx: RequestContext,
  ) {
    const hostelId = parse(uuid, id);
    const f = parse(z.object({ date: isoDate.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      const tz = requireTenant(ctx).timezone;
      const date = f.date ?? localDate(new Date(), tz);
      const rows = await trx
        .selectFrom('app.visitor as v')
        .leftJoin('app.student as s', 's.id', 'v.student_id')
        .select([
          'v.id',
          'v.name',
          'v.phone',
          'v.purpose',
          'v.student_id',
          's.full_name as student_name',
          'v.id_proof',
          'v.note',
          'v.checked_in_at',
          'v.checked_out_at',
        ])
        .where('v.hostel_id', '=', h.id)
        // A day either side covers every time zone; the local day is picked out below.
        .where('v.checked_in_at', '>=', new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000))
        .orderBy('v.checked_in_at', 'desc')
        .execute();
      return {
        date,
        visitors: rows
          .filter((v) => localDate(v.checked_in_at, tz) === date || !v.checked_out_at)
          .map((v) => ({
            id: v.id,
            name: v.name,
            phone: v.phone,
            purpose: v.purpose,
            studentId: v.student_id,
            studentName: v.student_name,
            idProof: v.id_proof,
            note: v.note,
            checkedInAt: v.checked_in_at.toISOString(),
            checkedOutAt: v.checked_out_at?.toISOString() ?? null,
          })),
      };
    });
  }

  @Post('hostels/:hostelId/visitors')
  @RequirePermission(H.MANAGE)
  async addVisitor(
    @Param('hostelId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const hostelId = parse(uuid, id);
    const b = parse(
      z.object({
        name: text(200),
        phone: phone.nullish(),
        purpose: text(300),
        studentId: uuid.nullish(),
        idProof: optText(120),
        note: optText(500),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const h = await this.hostel(ctx, trx, hostelId);
      if (b.studentId) {
        const resident = (
          await this.residents(trx, h.id, localDate(new Date(), requireTenant(ctx).timezone))
        ).some((r) => r.student_id === b.studentId);
        if (!resident) throw badRequest('not_resident', 'The student does not live in this hostel');
      }
      const v = await trx
        .insertInto('app.visitor')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: h.branch_id,
          hostel_id: h.id,
          name: b.name,
          phone: b.phone ?? null,
          purpose: b.purpose,
          student_id: b.studentId ?? null,
          id_proof: b.idProof,
          note: b.note,
          checked_in_at: new Date(),
          checked_in_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'hostel.visitor_in',
        { type: 'visitor', id: v.id },
        {
          hostelId: h.id,
          studentId: b.studentId ?? null,
        },
      );
      return { visitorId: v.id };
    });
  }

  @Post('visitors/:visitorId/checkout')
  @RequirePermission(H.MANAGE)
  @HttpCode(200)
  async checkoutVisitor(@Param('visitorId') id: string, @Ctx() ctx: RequestContext) {
    const visitorId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const v = await trx
        .selectFrom('app.visitor')
        .select(['id', 'hostel_id', 'checked_out_at'])
        .where('id', '=', visitorId)
        .executeTakeFirst();
      if (!v?.hostel_id) throw notFound('Visitor');
      await this.hostel(ctx, trx, v.hostel_id);
      if (v.checked_out_at) throw conflict('already_out', 'This visitor has already left');
      await trx
        .updateTable('app.visitor')
        .set({ checked_out_at: new Date(), checked_out_by_user_id: requireSession(ctx).userId })
        .where('id', '=', visitorId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hostel.visitor_out',
        { type: 'visitor', id: visitorId },
        {},
      );
      return { ok: true };
    });
  }

  // ---------------------------------------------------------------- families

  /** For students and parents: where each child stays and the last two weeks of roll calls. */
  @Get('mine')
  @RequirePermission(H.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = ctx.member!.subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])].filter((sid) =>
      this.authz.can(ctx, H.VIEW, { studentId: sid }),
    );
    return this.db.run(ctx, async (trx) => {
      if (!ids.length) return { children: [] };
      const rows = await trx
        .selectFrom('app.hostel_allocation as a')
        .innerJoin('app.hostel as h', 'h.id', 'a.hostel_id')
        .innerJoin('app.hostel_bed as b', 'b.id', 'a.bed_id')
        .innerJoin('app.hostel_room as r', 'r.id', 'b.room_id')
        .innerJoin('app.student as s', 's.id', 'a.student_id')
        .leftJoin('app.staff as w', 'w.id', 'h.warden_staff_id')
        .select([
          'a.student_id',
          's.full_name',
          'h.name as hostel',
          'r.name as room',
          'b.label as bed',
          'a.starts_on',
          'w.full_name as warden',
          'w.phone as warden_phone',
        ])
        .where('a.student_id', 'in', ids)
        .where('a.ends_on', 'is', null)
        .execute();
      const since = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
      const rolls = rows.length
        ? await trx
            .selectFrom('app.hostel_roll_entry as e')
            .innerJoin('app.hostel_roll_call as c', 'c.id', 'e.roll_call_id')
            .select(['e.student_id', 'c.on_date', 'c.session', 'e.status'])
            .where(
              'e.student_id',
              'in',
              rows.map((r) => r.student_id),
            )
            .where('c.on_date', '>=', since)
            .orderBy('c.on_date', 'desc')
            .execute()
        : [];
      return {
        children: rows.map((r) => ({
          studentId: r.student_id,
          name: r.full_name,
          hostel: r.hostel,
          room: r.room,
          bed: r.bed,
          since: r.starts_on,
          warden: r.warden ? { name: r.warden, phone: r.warden_phone } : null,
          rollCalls: rolls
            .filter((x) => x.student_id === r.student_id)
            .map((x) => ({ date: x.on_date, session: x.session, status: x.status })),
        })),
      };
    });
  }

  // ---------------------------------------------------------------- helpers

  private async hostel(ctx: RequestContext, trx: TenantTrx, id: string, lock = false) {
    const q = trx.selectFrom('app.hostel').selectAll().where('id', '=', id);
    const h = await (lock ? q.forUpdate() : q).executeTakeFirst();
    if (!h) throw notFound('Hostel');
    this.authz.authorize(ctx, H.MANAGE, { branchId: h.branch_id });
    return h;
  }

  private residents(trx: TenantTrx, hostelId: string, date: string) {
    return trx
      .selectFrom('app.hostel_allocation as a')
      .innerJoin('app.student as s', 's.id', 'a.student_id')
      .innerJoin('app.hostel_bed as b', 'b.id', 'a.bed_id')
      .innerJoin('app.hostel_room as r', 'r.id', 'b.room_id')
      .select(['a.student_id', 's.full_name', 'r.name as room', 'b.label as bed'])
      .where('a.hostel_id', '=', hostelId)
      .where('a.starts_on', '<=', date)
      .where((eb) => eb.or([eb('a.ends_on', 'is', null), eb('a.ends_on', '>=', date)]))
      .orderBy('r.name')
      .orderBy('b.label')
      .execute();
  }

  private async checkWarden(trx: TenantTrx, staffId: string | null) {
    if (!staffId) return;
    const s = await trx
      .selectFrom('app.staff')
      .select('status')
      .where('id', '=', staffId)
      .executeTakeFirst();
    if (!s || s.status !== 'active') throw notFound('Staff member');
  }
}

const hostelBody = z.object({
  branchId: uuid,
  name: text(80),
  kind: z.enum(['boys', 'girls', 'mixed']),
  wardenStaffId: uuid.nullish(),
});

function dayBefore(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function dup(code: string, message: string) {
  return (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw conflict(code, message);
    throw e;
  };
}
