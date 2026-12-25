import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { DeviceAllowed, RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { hhmm, isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { FeesService } from '../fees/fees.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { LiveHub, type LiveEvent } from './live-hub';
import {
  type Fix,
  type RouteRow,
  stopView,
  T,
  TransportService,
  type TripRow,
  tripView,
} from './transport.service';

const minor = z.number().int().min(0).max(1_000_000_000);
const lat = z.number().min(-90).max(90);
const lng = z.number().min(-180).max(180);
const direction = z.enum(['pickup', 'drop']);
/** A stream stays open at most this long; the client reconnects (or polls) after. */
const STREAM_MAX_MS = 3 * 60 * 60_000;
const PING_MS = 20_000;

const fixBody = z.object({
  latitude: lat,
  longitude: lng,
  at: z.iso.datetime({ offset: true }),
  speedKmh: z.number().min(0).max(300).nullish(),
  heading: z.number().min(0).lt(360).nullish(),
  accuracyM: z.number().min(0).max(100_000).nullish(),
});

const vehicleView = (v: {
  id: string;
  branch_id: string;
  registration_no: string;
  kind: string;
  capacity: number;
  note: string | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_position_at: Date | null;
  archived_at: Date | null;
}) => ({
  id: v.id,
  branchId: v.branch_id,
  registrationNo: v.registration_no,
  kind: v.kind,
  capacity: v.capacity,
  note: v.note,
  lastPositionAt: v.last_position_at?.toISOString() ?? null,
  archived: !!v.archived_at,
});

const routeView = (r: RouteRow) => ({
  id: r.id,
  branchId: r.branch_id,
  name: r.name,
  code: r.code,
  vehicleId: r.vehicle_id,
  driverStaffId: r.driver_staff_id,
  attendantStaffId: r.attendant_staff_id,
  feeMinor: Number(r.fee_minor),
  archived: !!r.archived_at,
});

/** Transport (ADR 0014 sections 2 and 3). */
@Controller('v1/transport')
export class TransportController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly transport: TransportService,
    private readonly people: PeopleService,
    private readonly fees: FeesService,
    private readonly notifications: NotificationsService,
    @Inject(LiveHub) private readonly hub: LiveHub,
  ) {}

  // ---------------------------------------------------------------- vehicles

  @Get('vehicles')
  @RequirePermission(T.MANAGE)
  async vehicles(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      let query = trx.selectFrom('app.vehicle').selectAll().orderBy('registration_no');
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      const rows = (await query.execute()).filter((v) =>
        this.authz.can(ctx, T.MANAGE, { branchId: v.branch_id }),
      );
      return { vehicles: rows.map(vehicleView) };
    });
  }

  @Post('vehicles')
  @RequirePermission(T.MANAGE)
  async createVehicle(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        branchId: uuid,
        registrationNo: text(30),
        kind: z.enum(['bus', 'van', 'car', 'other']).default('bus'),
        capacity: z.number().int().min(1).max(200),
        note: optText(500),
      }),
      body,
    );
    this.authz.authorize(ctx, T.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      const v = await trx
        .insertInto('app.vehicle')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          registration_no: b.registrationNo.toUpperCase(),
          kind: b.kind,
          capacity: b.capacity,
          note: b.note,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('vehicle_exists', 'A vehicle with this registration already exists'));
      await this.audit.record(
        trx,
        ctx,
        'transport.vehicle_added',
        { type: 'vehicle', id: v.id },
        {
          registrationNo: v.registration_no,
        },
      );
      return { vehicle: vehicleView(v) };
    });
  }

  @Put('vehicles/:vehicleId')
  @RequirePermission(T.MANAGE)
  async updateVehicle(
    @Param('vehicleId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const vehicleId = parse(uuid, id);
    const b = parse(
      z.object({
        registrationNo: text(30),
        kind: z.enum(['bus', 'van', 'car', 'other']),
        capacity: z.number().int().min(1).max(200),
        note: optText(500),
        archived: z.boolean().default(false),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const v = await trx
        .selectFrom('app.vehicle')
        .selectAll()
        .where('id', '=', vehicleId)
        .executeTakeFirst();
      if (!v) throw notFound('Vehicle');
      this.authz.authorize(ctx, T.MANAGE, { branchId: v.branch_id });
      const row = await trx
        .updateTable('app.vehicle')
        .set({
          registration_no: b.registrationNo.toUpperCase(),
          kind: b.kind,
          capacity: b.capacity,
          note: b.note,
          archived_at: b.archived ? (v.archived_at ?? new Date()) : null,
        })
        .where('id', '=', vehicleId)
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('vehicle_exists', 'A vehicle with this registration already exists'));
      await this.audit.record(
        trx,
        ctx,
        'transport.vehicle_updated',
        {
          type: 'vehicle',
          id: vehicleId,
        },
        b,
      );
      return { vehicle: vehicleView(row) };
    });
  }

  /**
   * Active staff at a branch, by name only, to choose a route's driver and attendant.
   * A transport manager needs this without the whole staff directory (staff.view).
   */
  @Get('crew')
  @RequirePermission(T.MANAGE)
  async crew(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid }), q);
    this.authz.authorize(ctx, T.MANAGE, { branchId: f.branchId });
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.staff')
        .select(['id', 'full_name', 'employee_no'])
        .where('branch_id', '=', f.branchId)
        .where('status', '=', 'active')
        .orderBy('full_name')
        .limit(1000)
        .execute();
      return {
        staff: rows.map((s) => ({ id: s.id, name: s.full_name, employeeNo: s.employee_no })),
      };
    });
  }

  // ---------------------------------------------------------------- routes and stops

  /** Routes the caller runs, crews, or has a child on. */
  @Get('routes')
  @RequirePermission(T.VIEW)
  async routes(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.transport_route')
        .selectAll()
        .where('archived_at', 'is', null)
        .orderBy('name');
      if (f.branchId) query = query.where('branch_id', '=', f.branchId);
      const out = [];
      for (const r of await query.execute()) {
        const access = await this.transport.access(ctx, trx, r, T.VIEW);
        if (access) out.push({ ...routeView(r), access });
      }
      const ids = out.map((r) => r.id);
      const counts = ids.length
        ? await trx
            .selectFrom('app.transport_assignment')
            .select(['route_id', (eb) => eb.fn.countAll<string>().as('n')])
            .where('route_id', 'in', ids)
            .where('ends_on', 'is', null)
            .groupBy('route_id')
            .execute()
        : [];
      const riders = new Map(counts.map((c) => [c.route_id, Number(c.n)]));
      return { routes: out.map((r) => ({ ...r, riders: riders.get(r.id) ?? 0 })) };
    });
  }

  @Post('routes')
  @RequirePermission(T.MANAGE)
  async createRoute(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(routeBody, body);
    this.authz.authorize(ctx, T.MANAGE, { branchId: b.branchId });
    return this.db.run(ctx, async (trx) => {
      await this.checkCrew(trx, b.branchId, b);
      const r = await trx
        .insertInto('app.transport_route')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          branch_id: b.branchId,
          name: b.name,
          code: b.code,
          vehicle_id: b.vehicleId ?? null,
          driver_staff_id: b.driverStaffId ?? null,
          attendant_staff_id: b.attendantStaffId ?? null,
          fee_minor: b.feeMinor,
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('route_exists', 'A route with this name already exists in the branch'));
      await this.audit.record(
        trx,
        ctx,
        'transport.route_created',
        { type: 'route', id: r.id },
        {
          name: r.name,
        },
      );
      return { route: routeView(r) };
    });
  }

  /** A route with its stops; managers and crew also get the riders. */
  @Get('routes/:routeId')
  @RequirePermission(T.VIEW)
  async getRoute(@Param('routeId') id: string, @Ctx() ctx: RequestContext) {
    const routeId = parse(uuid, id);
    return this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, routeId);
      const access = await this.transport.require(ctx, trx, r, T.VIEW);
      const stops = await this.transport.stops(trx, r.id);
      const riders =
        access === 'family'
          ? []
          : await trx
              .selectFrom('app.transport_assignment as a')
              .innerJoin('app.student as s', 's.id', 'a.student_id')
              .select([
                'a.id',
                'a.student_id',
                'a.stop_id',
                'a.direction',
                'a.starts_on',
                's.full_name',
                's.admission_no',
              ])
              .where('a.route_id', '=', r.id)
              .where('a.ends_on', 'is', null)
              .orderBy('s.full_name')
              .execute();
      const vehicle = r.vehicle_id
        ? await trx
            .selectFrom('app.vehicle')
            .select(['registration_no', 'kind', 'capacity'])
            .where('id', '=', r.vehicle_id)
            .executeTakeFirst()
        : undefined;
      const crew = await trx
        .selectFrom('app.staff')
        .select(['id', 'full_name', 'phone'])
        .where(
          'id',
          'in',
          [r.driver_staff_id, r.attendant_staff_id]
            .filter((x): x is string => !!x)
            .concat(['00000000-0000-0000-0000-000000000000']),
        )
        .execute();
      const name = (sid: string | null) => crew.find((c) => c.id === sid);
      const trips = await trx
        .selectFrom('app.trip')
        .selectAll()
        .where('route_id', '=', r.id)
        .where('on_date', '=', this.transport.today(ctx))
        .where('status', '<>', 'cancelled')
        .execute();
      return {
        route: routeView(r),
        access,
        vehicle: vehicle
          ? {
              registrationNo: vehicle.registration_no,
              kind: vehicle.kind,
              capacity: vehicle.capacity,
            }
          : null,
        driver: name(r.driver_staff_id)
          ? {
              name: name(r.driver_staff_id)!.full_name,
              // Families see the crew's phone so they can call the bus.
              phone: name(r.driver_staff_id)!.phone,
            }
          : null,
        attendant: name(r.attendant_staff_id)
          ? {
              name: name(r.attendant_staff_id)!.full_name,
              phone: name(r.attendant_staff_id)!.phone,
            }
          : null,
        stops: stops.map(stopView),
        riders: riders.map((a) => ({
          assignmentId: a.id,
          studentId: a.student_id,
          name: a.full_name,
          admissionNo: a.admission_no,
          stopId: a.stop_id,
          direction: a.direction,
          startsOn: a.starts_on,
        })),
        today: trips.map(tripView),
      };
    });
  }

  @Put('routes/:routeId')
  @RequirePermission(T.MANAGE)
  async updateRoute(
    @Param('routeId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const routeId = parse(uuid, id);
    const b = parse(routeBody.safeExtend({ archived: z.boolean().default(false) }), body);
    return this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, routeId, true);
      await this.transport.require(ctx, trx, r, T.MANAGE, ['manage']);
      if (b.branchId !== r.branch_id)
        throw badRequest('branch_fixed', 'A route stays in its branch');
      await this.checkCrew(trx, r.branch_id, b);
      const row = await trx
        .updateTable('app.transport_route')
        .set({
          name: b.name,
          code: b.code,
          vehicle_id: b.vehicleId ?? null,
          driver_staff_id: b.driverStaffId ?? null,
          attendant_staff_id: b.attendantStaffId ?? null,
          fee_minor: b.feeMinor,
          archived_at: b.archived ? (r.archived_at ?? new Date()) : null,
          updated_at: new Date(),
        })
        .where('id', '=', routeId)
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch(dup('route_exists', 'A route with this name already exists in the branch'));
      await this.audit.record(
        trx,
        ctx,
        'transport.route_updated',
        { type: 'route', id: routeId },
        b,
      );
      return { route: routeView(row) };
    });
  }

  /**
   * Replaces the route's stops with this ordered list. Stops kept carry their id; a
   * stop left out is archived (assignments to it must move first).
   */
  @Put('routes/:routeId/stops')
  @RequirePermission(T.MANAGE)
  async putStops(@Param('routeId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const routeId = parse(uuid, id);
    const b = parse(
      z.object({
        stops: z
          .array(
            z.object({
              id: uuid.optional(),
              name: text(120),
              latitude: lat,
              longitude: lng,
              radiusM: z.number().int().min(20).max(2000).default(150),
              pickupTime: hhmm.nullish(),
              dropTime: hhmm.nullish(),
              feeMinor: minor.nullish(),
            }),
          )
          .max(200),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, routeId, true);
      await this.transport.require(ctx, trx, r, T.MANAGE, ['manage']);
      const current = await this.transport.stops(trx, r.id);
      const keep = new Set(b.stops.map((s) => s.id).filter(Boolean));
      for (const s of b.stops)
        if (s.id && !current.some((c) => c.id === s.id)) throw notFound('Stop');
      const dropped = current.filter((c) => !keep.has(c.id)).map((c) => c.id);
      if (dropped.length) {
        const used = await trx
          .selectFrom('app.transport_assignment')
          .select('stop_id')
          .where('stop_id', 'in', dropped)
          .where('ends_on', 'is', null)
          .executeTakeFirst();
        if (used) throw conflict('stop_in_use', 'Move the students at a stop before removing it');
        await trx
          .updateTable('app.route_stop')
          .set({ archived_at: new Date() })
          .where('id', 'in', dropped)
          .execute();
      }
      // Sequence numbers are unique among live stops: park the kept ones out of the way first.
      if (keep.size)
        await trx
          .updateTable('app.route_stop')
          .set((eb) => ({ seq: eb('seq', '+', 100) }))
          .where('id', 'in', [...keep] as string[])
          .execute();
      const tenantId = requireTenant(ctx).tenantId;
      for (const [i, s] of b.stops.entries()) {
        const values = {
          seq: i + 1,
          name: s.name,
          latitude: s.latitude,
          longitude: s.longitude,
          radius_m: s.radiusM,
          pickup_time: s.pickupTime ?? null,
          drop_time: s.dropTime ?? null,
          fee_minor: s.feeMinor ?? null,
        };
        if (s.id)
          await trx.updateTable('app.route_stop').set(values).where('id', '=', s.id).execute();
        else
          await trx
            .insertInto('app.route_stop')
            .values({ tenant_id: tenantId, route_id: r.id, ...values })
            .execute();
      }
      await this.audit.record(
        trx,
        ctx,
        'transport.stops_updated',
        { type: 'route', id: r.id },
        {
          stops: b.stops.length,
          removed: dropped.length,
        },
      );
      return { stops: (await this.transport.stops(trx, r.id)).map(stopView) };
    });
  }

  // ---------------------------------------------------------------- assignments

  @Post('assignments')
  @RequirePermission(T.MANAGE)
  async assign(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        studentId: uuid,
        routeId: uuid,
        stopId: uuid,
        direction: z.enum(['both', 'pickup', 'drop']).default('both'),
        startsOn: isoDate,
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, b.routeId);
      await this.transport.require(ctx, trx, r, T.MANAGE, ['manage']);
      if (r.archived_at) throw conflict('route_archived', 'This route is archived');
      const { student } = await this.people.student(ctx, trx, b.studentId, 'students.view');
      if (student.branch_id !== r.branch_id)
        throw badRequest('other_branch', 'The student belongs to another branch');
      const stop = (await this.transport.stops(trx, r.id)).find((s) => s.id === b.stopId);
      if (!stop) throw notFound('Stop');
      // One active assignment per student: moving routes ends the old one the day before.
      const prior = await trx
        .selectFrom('app.transport_assignment')
        .select(['id', 'starts_on'])
        .where('student_id', '=', b.studentId)
        .where('ends_on', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (prior) {
        if (prior.starts_on >= b.startsOn)
          throw conflict('assignment_overlap', 'The student already rides from that date');
        await trx
          .updateTable('app.transport_assignment')
          .set({ ends_on: dayBefore(b.startsOn) })
          .where('id', '=', prior.id)
          .execute();
      }
      const a = await trx
        .insertInto('app.transport_assignment')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          student_id: b.studentId,
          route_id: r.id,
          stop_id: stop.id,
          direction: b.direction,
          starts_on: b.startsOn,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'transport.assigned',
        { type: 'student', id: b.studentId },
        {
          routeId: r.id,
          stopId: stop.id,
          direction: b.direction,
          startsOn: b.startsOn,
          replaced: prior?.id ?? null,
        },
      );
      return { assignmentId: a.id };
    });
  }

  @Post('assignments/:assignmentId/end')
  @RequirePermission(T.MANAGE)
  @HttpCode(200)
  async endAssignment(
    @Param('assignmentId') id: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const assignmentId = parse(uuid, id);
    const b = parse(z.object({ endsOn: isoDate }), body);
    return this.db.run(ctx, async (trx) => {
      const a = await trx
        .selectFrom('app.transport_assignment')
        .selectAll()
        .where('id', '=', assignmentId)
        .forUpdate()
        .executeTakeFirst();
      if (!a) throw notFound('Assignment');
      await this.transport.require(
        ctx,
        trx,
        await this.transport.route(trx, a.route_id),
        T.MANAGE,
        ['manage'],
      );
      if (a.ends_on) throw conflict('already_ended', 'This assignment has already ended');
      if (b.endsOn < a.starts_on)
        throw badRequest('before_start', 'The end date is before the assignment started');
      await trx
        .updateTable('app.transport_assignment')
        .set({ ends_on: b.endsOn })
        .where('id', '=', assignmentId)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'transport.unassigned',
        {
          type: 'student',
          id: a.student_id,
        },
        { routeId: a.route_id, endsOn: b.endsOn },
      );
      return { ok: true };
    });
  }

  /**
   * Raises one invoice per active assignment for a billing period (stop fee, else the
   * route's). Billing the same period again skips everyone already billed.
   */
  @Post('routes/:routeId/bill')
  @RequirePermission(T.MANAGE)
  @HttpCode(200)
  async bill(@Param('routeId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const routeId = parse(uuid, id);
    const b = parse(z.object({ periodLabel: text(40), dueOn: isoDate }), body);
    return this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, routeId, true);
      await this.transport.require(ctx, trx, r, T.MANAGE, ['manage']);
      const rows = await trx
        .selectFrom('app.transport_assignment as a')
        .innerJoin('app.route_stop as s', 's.id', 'a.stop_id')
        .innerJoin('app.student as st', 'st.id', 'a.student_id')
        .leftJoin('app.transport_charge as c', (j) =>
          j.onRef('c.assignment_id', '=', 'a.id').on('c.period_label', '=', b.periodLabel),
        )
        .select(['a.id', 'a.student_id', 'st.branch_id', 's.fee_minor', 'c.invoice_id'])
        .where('a.route_id', '=', r.id)
        .where('a.ends_on', 'is', null)
        .where('st.status', '=', 'active')
        .execute();
      let created = 0;
      let skipped = 0;
      let totalMinor = 0;
      for (const a of rows) {
        const amount = Number(a.fee_minor ?? r.fee_minor);
        if (a.invoice_id || amount <= 0) {
          skipped++;
          continue;
        }
        const invoiceId = await this.fees.addModuleCharge(trx, ctx, 'Transport', {
          studentId: a.student_id,
          branchId: a.branch_id,
          title: `Transport: ${r.name} (${b.periodLabel})`.slice(0, 200),
          amountMinor: amount,
          dueOn: b.dueOn,
        });
        await trx
          .insertInto('app.transport_charge')
          .values({
            tenant_id: requireTenant(ctx).tenantId,
            assignment_id: a.id,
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
        'transport.billed',
        { type: 'route', id: r.id },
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

  // ---------------------------------------------------------------- the caller's own view

  /** For students and parents: each child's route, stop and today's running trip. */
  @Get('mine')
  @RequirePermission(T.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    const subject = ctx.member!.subject;
    const ids = [...new Set([...subject.studentIds, ...subject.childStudentIds])];
    return this.db.run(ctx, async (trx) => {
      if (!ids.length) return { children: [] };
      const rows = await trx
        .selectFrom('app.transport_assignment as a')
        .innerJoin('app.student as s', 's.id', 'a.student_id')
        .innerJoin('app.transport_route as r', 'r.id', 'a.route_id')
        .innerJoin('app.route_stop as st', 'st.id', 'a.stop_id')
        .select([
          'a.student_id',
          's.full_name',
          'a.route_id',
          'r.name as route_name',
          'a.stop_id',
          'st.name as stop_name',
          'st.pickup_time',
          'st.drop_time',
          'a.direction',
        ])
        .where('a.student_id', 'in', ids)
        .where('a.ends_on', 'is', null)
        .execute();
      const visible = rows.filter((r) => this.authz.can(ctx, T.VIEW, { studentId: r.student_id }));
      const routeIds = [...new Set(visible.map((r) => r.route_id))];
      const trips = routeIds.length
        ? await trx
            .selectFrom('app.trip')
            .selectAll()
            .where('route_id', 'in', routeIds)
            .where('on_date', '=', this.transport.today(ctx))
            .where('status', '=', 'running')
            .execute()
        : [];
      return {
        children: visible.map((r) => ({
          studentId: r.student_id,
          name: r.full_name,
          routeId: r.route_id,
          routeName: r.route_name,
          stopId: r.stop_id,
          stopName: r.stop_name,
          pickupTime: r.pickup_time?.slice(0, 5) ?? null,
          dropTime: r.drop_time?.slice(0, 5) ?? null,
          direction: r.direction,
          runningTrips: trips
            .filter((t) => t.route_id === r.route_id)
            .filter((t) => r.direction === 'both' || r.direction === t.direction)
            .map((t) => ({
              id: t.id,
              direction: t.direction,
              startedAt: t.started_at.toISOString(),
            })),
        })),
      };
    });
  }

  /** For drivers and attendants: their routes and today's trips. */
  @Get('drive')
  @RequirePermission(T.TRACK)
  async drive(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const mine = await this.transport.myStaffIds(ctx, trx);
      if (!mine.length || !this.authz.can(ctx, T.TRACK, { userId: requireSession(ctx).userId }))
        return { routes: [] };
      const routes = await trx
        .selectFrom('app.transport_route')
        .selectAll()
        .where('archived_at', 'is', null)
        .where((eb) =>
          eb.or([eb('driver_staff_id', 'in', mine), eb('attendant_staff_id', 'in', mine)]),
        )
        .orderBy('name')
        .execute();
      const trips = routes.length
        ? await trx
            .selectFrom('app.trip')
            .selectAll()
            .where(
              'route_id',
              'in',
              routes.map((r) => r.id),
            )
            .where('on_date', '=', this.transport.today(ctx))
            .where('status', '<>', 'cancelled')
            .execute()
        : [];
      return {
        routes: routes.map((r) => ({
          ...routeView(r),
          today: trips.filter((t) => t.route_id === r.id).map(tripView),
        })),
      };
    });
  }

  // ---------------------------------------------------------------- trips

  /** Starts today's run of a route: by its driver or attendant, or by a manager (console). */
  @Post('trips')
  @RequirePermission(T.VIEW)
  async startTrip(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ routeId: uuid, direction }), body);
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const r = await this.transport.route(trx, b.routeId, true);
      const access = await this.crewOrManager(ctx, trx, r);
      if (r.archived_at) throw conflict('route_archived', 'This route is archived');
      const today = this.transport.today(ctx);
      const existing = await trx
        .selectFrom('app.trip')
        .select(['id', 'status'])
        .where('route_id', '=', r.id)
        .where('on_date', '=', today)
        .where('direction', '=', b.direction)
        .where('status', '<>', 'cancelled')
        .executeTakeFirst();
      if (existing)
        throw conflict(
          existing.status === 'running' ? 'trip_running' : 'trip_done',
          existing.status === 'running'
            ? 'This trip is already running'
            : 'This trip has already run today',
        );
      if (r.vehicle_id) {
        const busy = await trx
          .selectFrom('app.trip')
          .select('id')
          .where('vehicle_id', '=', r.vehicle_id)
          .where('status', '=', 'running')
          .executeTakeFirst();
        if (busy) throw conflict('vehicle_busy', 'The vehicle is on another trip');
      }
      const mine = await this.transport.myStaffIds(ctx, trx);
      const t = await trx
        .insertInto('app.trip')
        .values({
          tenant_id: tenant.tenantId,
          route_id: r.id,
          vehicle_id: r.vehicle_id,
          driver_staff_id: r.driver_staff_id,
          direction: b.direction,
          on_date: today,
          source: access === 'crew' ? 'app' : 'console',
          started_by_user_id: requireSession(ctx).userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'transport.trip_started',
        { type: 'trip', id: t.id },
        {
          routeId: r.id,
          direction: b.direction,
          byCrew: mine.length > 0 && access === 'crew',
        },
      );
      // The first stop's families hear the bus has set off.
      const first = this.transport.ordered(await this.transport.stops(trx, r.id), b.direction)[0];
      const alerts = first
        ? await this.transport.queueApproaching(
            ctx,
            trx,
            r,
            t,
            first,
            b.direction === 'drop' ? 'school' : 'the start of the route',
          )
        : 0;
      return { trip: t, alerts };
    });
    if (out.alerts) this.notifications.kick(tenant.tenantId);
    this.hub.publish(tenant.tenantId, {
      type: 'status',
      tripId: out.trip.id,
      status: 'running',
      at: new Date().toISOString(),
    });
    return { trip: tripView(out.trip) };
  }

  @Post('trips/:tripId/end')
  @RequirePermission(T.VIEW)
  @HttpCode(200)
  async endTrip(@Param('tripId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tripId = parse(uuid, id);
    const b = parse(z.object({ cancel: z.boolean().default(false) }), body ?? {});
    const tenant = requireTenant(ctx);
    const trip = await this.db.run(ctx, async (trx) => {
      const t = await this.transport.trip(trx, tripId, true);
      await this.crewOrManager(ctx, trx, await this.transport.route(trx, t.route_id));
      if (t.status !== 'running') throw conflict('trip_not_running', 'This trip is not running');
      const row = await trx
        .updateTable('app.trip')
        .set({ status: b.cancel ? 'cancelled' : 'completed', ended_at: new Date() })
        .where('id', '=', tripId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        b.cancel ? 'transport.trip_cancelled' : 'transport.trip_ended',
        { type: 'trip', id: tripId },
        {},
      );
      return row;
    });
    this.hub.publish(tenant.tenantId, {
      type: 'status',
      tripId,
      status: trip.status,
      at: new Date().toISOString(),
    });
    return { trip: tripView(trip) };
  }

  /**
   * Live fixes from the driver PWA (for its running trip) or from a GPS tracker (for its
   * vehicle's running trip). Up to 100 fixes per call, so an offline queue can catch up.
   */
  @Post('positions')
  @DeviceAllowed()
  @RequirePermission(T.TRACK)
  @HttpCode(200)
  async positions(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({ tripId: uuid.optional(), fixes: z.array(fixBody).min(1).max(100) }),
      body,
    );
    const tenant = requireTenant(ctx);
    const device = requireSession(ctx).device;
    const fixes: Fix[] = b.fixes.map((f) => ({ ...f, at: new Date(f.at) }));
    const latest = Math.max(...fixes.map((f) => f.at.getTime()));
    if (latest > Date.now() + 2 * 60_000)
      throw badRequest('future_fix', 'A fix is dated in the future; check the device clock');
    const out = await this.db.run(ctx, async (trx) => {
      let trip: TripRow | undefined;
      if (device) {
        if (device.kind !== 'gps' || !device.vehicleId)
          throw new AppError(
            403,
            'wrong_device',
            'Only a GPS tracker fitted to a vehicle posts fixes',
          );
        trip = await trx
          .selectFrom('app.trip')
          .selectAll()
          .where('vehicle_id', '=', device.vehicleId)
          .where('status', '=', 'running')
          .forUpdate()
          .executeTakeFirst();
        if (b.tripId && trip?.id !== b.tripId) throw notFound('Trip');
        if (!trip) {
          // No run in progress: keep where the vehicle is, alert no one.
          const last = fixes.reduce((a, f) => (f.at > a.at ? f : a));
          await trx
            .updateTable('app.vehicle')
            .set({
              last_latitude: last.latitude,
              last_longitude: last.longitude,
              last_position_at: last.at,
            })
            .where('id', '=', device.vehicleId)
            .execute();
          return null;
        }
      } else {
        if (!b.tripId) throw badRequest('trip_required', 'Give the trip these fixes belong to');
        trip = await this.transport.trip(trx, b.tripId, true);
        const r = await this.transport.route(trx, trip.route_id);
        const access = await this.transport.access(ctx, trx, r, T.TRACK);
        if (access !== 'crew') throw notFound('Trip');
      }
      if (trip.status !== 'running') throw conflict('trip_not_running', 'This trip is not running');
      return this.transport.applyFixes(ctx, trx, trip, fixes);
    });
    if (!out) return { tripId: null, stored: 0 };
    if (out.alerts) this.notifications.kick(tenant.tenantId);
    for (const e of out.events) this.hub.publish(tenant.tenantId, e);
    return {
      tripId: out.events[0]?.tripId ?? b.tripId ?? null,
      stored: out.stored,
      alerts: out.alerts,
    };
  }

  /** The crew marks a child on or off the bus (or not there); families are told. */
  @Post('trips/:tripId/boarding')
  @RequirePermission(T.VIEW)
  async boarding(@Param('tripId') id: string, @Body() body: unknown, @Ctx() ctx: RequestContext) {
    const tripId = parse(uuid, id);
    const b = parse(
      z.object({ studentId: uuid, event: z.enum(['boarded', 'dropped', 'absent']) }),
      body,
    );
    const tenant = requireTenant(ctx);
    const out = await this.db.run(ctx, async (trx) => {
      const t = await this.transport.trip(trx, tripId);
      const r = await this.transport.route(trx, t.route_id);
      await this.crewOrManager(ctx, trx, r);
      if (t.status !== 'running') throw conflict('trip_not_running', 'This trip is not running');
      const rider = (await this.transport.riders(trx, r.id, t.direction, t.on_date)).find(
        (x) => x.student_id === b.studentId,
      );
      if (!rider) throw badRequest('not_on_route', 'The student does not ride this trip');
      const row = await trx
        .insertInto('app.trip_boarding')
        .values({
          tenant_id: tenant.tenantId,
          trip_id: t.id,
          student_id: b.studentId,
          stop_id: rider.stop_id,
          event: b.event,
          source: 'app',
          by_user_id: requireSession(ctx).userId,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'trip_id', 'student_id', 'event']).doNothing())
        .returning(['id', 'at'])
        .executeTakeFirst();
      if (!row) return { recorded: false, alerts: 0 };
      const stop = await trx
        .selectFrom('app.route_stop')
        .select('name')
        .where('id', '=', rider.stop_id)
        .executeTakeFirst();
      const alerts =
        b.event === 'absent'
          ? 0
          : await this.notifications.queueForGuardians(trx, tenant.tenantId, [
              {
                studentId: b.studentId,
                kind: 'bus_boarding',
                params: {
                  org: tenant.name,
                  route: r.name,
                  stop: stop?.name ?? '',
                  event: b.event === 'boarded' ? 'boarded the bus' : 'got off the bus',
                  time: this.transport.localTime(ctx, row.at),
                },
                dedupeKey: `bus_boarding:${t.id}:${b.studentId}:${b.event}`,
                channels: ['in_app', 'push'],
              },
            ]);
      await this.audit.record(
        trx,
        ctx,
        'transport.boarding',
        { type: 'trip', id: t.id },
        {
          studentId: b.studentId,
          event: b.event,
        },
      );
      return { recorded: true, alerts };
    });
    if (out.alerts) this.notifications.kick(tenant.tenantId);
    return { recorded: out.recorded };
  }

  /** A snapshot of a trip for the live view; the stream sends changes after it. */
  @Get('trips/:tripId/live')
  @RequirePermission(T.VIEW)
  async live(@Param('tripId') id: string, @Ctx() ctx: RequestContext) {
    const tripId = parse(uuid, id);
    return this.db.run(ctx, (trx) => this.snapshot(ctx, trx, tripId));
  }

  /**
   * Server-sent events for one trip (ADR 0014 section 2): `snapshot` first, then
   * `position`, `stop` and `status` as they happen; a comment every 20 s keeps proxies
   * from closing the connection. The client reads it with fetch, so the tenant header
   * and cookie go with it.
   */
  @Get('trips/:tripId/stream')
  @RequirePermission(T.VIEW)
  async stream(
    @Param('tripId') id: string,
    @Ctx() ctx: RequestContext,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const tripId = parse(uuid, id);
    const tenantId = requireTenant(ctx).tenantId;
    const first = await this.db.run(ctx, (trx) => this.snapshot(ctx, trx, tripId));
    res.status(200);
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    res.setHeader('cache-control', 'no-cache, no-transform');
    res.setHeader('x-accel-buffering', 'no');
    res.flushHeaders();
    const send = (type: string, data: unknown) =>
      res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    send('snapshot', first);
    if (first.trip.status !== 'running') {
      res.end();
      return;
    }
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      off();
      clearInterval(ping);
      clearTimeout(cap);
      res.end();
    };
    const off = this.hub.subscribe(tenantId, tripId, (e: LiveEvent) => {
      send(e.type, e);
      if (e.type === 'status' && e.status !== 'running') close();
    });
    const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);
    const cap = setTimeout(close, STREAM_MAX_MS);
    req.on('close', close);
  }

  // ---------------------------------------------------------------- helpers

  private async snapshot(ctx: RequestContext, trx: TenantTrx, tripId: string) {
    const t = await this.transport.trip(trx, tripId);
    const r = await this.transport.route(trx, t.route_id);
    const access = await this.transport.require(ctx, trx, r, T.VIEW);
    const stops = this.transport.ordered(await this.transport.stops(trx, r.id), t.direction);
    const events = await trx
      .selectFrom('app.trip_stop_event')
      .select(['stop_id', 'kind', 'at'])
      .where('trip_id', '=', t.id)
      .execute();
    const view = tripView(t);
    // Families see where the bus is only while it is running, and never its history.
    const position = access === 'family' && t.status !== 'running' ? null : view.position;
    return {
      trip: { ...view, position },
      route: { id: r.id, name: r.name },
      stops: stops.map((s) => ({
        ...stopView(s),
        arrivedAt:
          events.find((e) => e.stop_id === s.id && e.kind === 'arrived')?.at.toISOString() ?? null,
        departedAt:
          events.find((e) => e.stop_id === s.id && e.kind === 'departed')?.at.toISOString() ?? null,
      })),
    };
  }

  /** Drivers and attendants (track, self) or managers (manage, branch) run trips. */
  private async crewOrManager(ctx: RequestContext, trx: TenantTrx, r: RouteRow) {
    if (await this.transport.access(ctx, trx, r, T.MANAGE)) {
      this.authz.checkEntitlement(requireTenant(ctx), T.MANAGE);
      return 'manage' as const;
    }
    const a = await this.transport.access(ctx, trx, r, T.TRACK);
    if (a === 'crew') return 'crew' as const;
    if (await this.transport.access(ctx, trx, r, T.VIEW)) throw forbidden();
    throw notFound('Route');
  }

  private async checkCrew(
    trx: TenantTrx,
    branchId: string,
    b: {
      vehicleId?: string | null;
      driverStaffId?: string | null;
      attendantStaffId?: string | null;
    },
  ) {
    if (b.vehicleId) {
      const v = await trx
        .selectFrom('app.vehicle')
        .select(['branch_id', 'archived_at'])
        .where('id', '=', b.vehicleId)
        .executeTakeFirst();
      if (!v || v.archived_at) throw notFound('Vehicle');
      if (v.branch_id !== branchId)
        throw badRequest('other_branch', 'The vehicle is in another branch');
    }
    for (const sid of [b.driverStaffId, b.attendantStaffId]) {
      if (!sid) continue;
      const s = await trx
        .selectFrom('app.staff')
        .select(['status'])
        .where('id', '=', sid)
        .executeTakeFirst();
      if (!s || s.status !== 'active') throw notFound('Staff member');
    }
  }
}

const routeBody = z.object({
  branchId: uuid,
  name: text(80),
  code: optText(20),
  vehicleId: uuid.nullish(),
  driverStaffId: uuid.nullish(),
  attendantStaffId: uuid.nullish(),
  feeMinor: minor.default(0),
});

function dayBefore(date: string) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

/** Maps a unique violation to a 409 with this code. */
function dup(code: string, message: string) {
  return (e: unknown): never => {
    if ((e as { code?: string }).code === '23505') throw conflict(code, message);
    throw e;
  };
}
