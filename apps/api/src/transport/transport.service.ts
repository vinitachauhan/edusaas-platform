import { Injectable } from '@nestjs/common';
import { localDate } from '@edusaas/domain';
import { AuthorizationService } from '../authz/authorization.service';
import { forbidden, notFound } from '../common/errors';
import { requireTenant, type RequestContext } from '../common/request-context';
import { NotificationsService } from '../notifications/notifications.service';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import type { LiveEvent } from './live-hub';

export const T = {
  VIEW: 'transport.view',
  MANAGE: 'transport.manage',
  TRACK: 'transport.track',
} as const;

/** How a caller relates to a route: runs it, drives it, or has a child on it. */
export type RouteAccess = 'manage' | 'crew' | 'family';

export type RouteRow = {
  id: string;
  branch_id: string;
  name: string;
  code: string | null;
  vehicle_id: string | null;
  driver_staff_id: string | null;
  attendant_staff_id: string | null;
  fee_minor: string;
  archived_at: Date | null;
};

export type StopRow = {
  id: string;
  seq: number;
  name: string;
  latitude: number;
  longitude: number;
  radius_m: number;
  pickup_time: string | null;
  drop_time: string | null;
  fee_minor: string | null;
};

export type TripRow = {
  id: string;
  route_id: string;
  vehicle_id: string | null;
  driver_staff_id: string | null;
  direction: 'pickup' | 'drop';
  on_date: string;
  status: 'running' | 'completed' | 'cancelled';
  source: 'app' | 'device' | 'console';
  started_at: Date;
  ended_at: Date | null;
  last_latitude: number | null;
  last_longitude: number | null;
  last_speed_kmh: number | null;
  last_heading: number | null;
  last_position_at: Date | null;
};

export type Fix = {
  latitude: number;
  longitude: number;
  at: Date;
  speedKmh?: number | null;
  heading?: number | null;
  accuracyM?: number | null;
};

/** Fixes this far off are ignored for stop detection (still stored). */
const MAX_ACCURACY_FOR_STOPS_M = 200;

/** Great-circle distance in metres. */
export function distanceM(a: { lat: number; lng: number }, b: { lat: number; lng: number }) {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const tripView = (t: TripRow) => ({
  id: t.id,
  routeId: t.route_id,
  direction: t.direction,
  date: t.on_date,
  status: t.status,
  source: t.source,
  startedAt: t.started_at.toISOString(),
  endedAt: t.ended_at?.toISOString() ?? null,
  position:
    t.last_latitude !== null && t.last_longitude !== null && t.last_position_at
      ? {
          latitude: t.last_latitude,
          longitude: t.last_longitude,
          speedKmh: t.last_speed_kmh,
          heading: t.last_heading,
          at: t.last_position_at.toISOString(),
        }
      : null,
});

export const stopView = (s: StopRow) => ({
  id: s.id,
  seq: s.seq,
  name: s.name,
  latitude: s.latitude,
  longitude: s.longitude,
  radiusM: s.radius_m,
  pickupTime: s.pickup_time?.slice(0, 5) ?? null,
  dropTime: s.drop_time?.slice(0, 5) ?? null,
  feeMinor: s.fee_minor === null ? null : Number(s.fee_minor),
});

@Injectable()
export class TransportService {
  constructor(
    private readonly authz: AuthorizationService,
    private readonly notifications: NotificationsService,
  ) {}

  today(ctx: RequestContext, at = new Date()) {
    return localDate(at, requireTenant(ctx).timezone);
  }

  localTime(ctx: RequestContext, at: Date) {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: requireTenant(ctx).timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(at);
  }

  async route(trx: TenantTrx, id: string, lock = false): Promise<RouteRow> {
    const q = trx.selectFrom('app.transport_route').selectAll().where('id', '=', id);
    const r = await (lock ? q.forUpdate() : q).executeTakeFirst();
    if (!r) throw notFound('Route');
    return r;
  }

  /** Staff records that are the caller (a driver or attendant signed in). */
  async myStaffIds(ctx: RequestContext, trx: TenantTrx): Promise<string[]> {
    if (ctx.session?.device) return [];
    const membershipId = ctx.member?.membershipId;
    if (!membershipId) return [];
    const rows = await trx
      .selectFrom('app.staff')
      .select('id')
      .where('membership_id', '=', membershipId)
      .execute();
    return rows.map((r) => r.id);
  }

  /**
   * The strongest way the caller may use `permission` on this route: managing it at its
   * branch, crewing it (driver or attendant, self scope), or as the family of a student
   * assigned to it (self or linked children). Null if none.
   */
  async access(
    ctx: RequestContext,
    trx: TenantTrx,
    route: RouteRow,
    permission: string,
  ): Promise<RouteAccess | null> {
    if (this.authz.can(ctx, permission, { branchId: route.branch_id })) return 'manage';
    const mine = await this.myStaffIds(ctx, trx);
    const crew = [route.driver_staff_id, route.attendant_staff_id].filter(Boolean);
    if (
      mine.some((id) => crew.includes(id)) &&
      this.authz.can(ctx, permission, { userId: ctx.session!.userId })
    )
      return 'crew';
    const subject = ctx.member?.subject;
    const kids = [...(subject?.studentIds ?? []), ...(subject?.childStudentIds ?? [])];
    if (!kids.length) return null;
    const riders = await trx
      .selectFrom('app.transport_assignment')
      .select('student_id')
      .where('route_id', '=', route.id)
      .where('ends_on', 'is', null)
      .where('student_id', 'in', kids)
      .execute();
    return riders.some((r) => this.authz.can(ctx, permission, { studentId: r.student_id }))
      ? 'family'
      : null;
  }

  async require(
    ctx: RequestContext,
    trx: TenantTrx,
    route: RouteRow,
    permission: string,
    allowed: readonly RouteAccess[] = ['manage', 'crew', 'family'],
  ): Promise<RouteAccess> {
    this.authz.checkEntitlement(requireTenant(ctx), permission);
    const a = await this.access(ctx, trx, route, permission);
    if (!a) throw notFound('Route');
    if (!allowed.includes(a)) throw forbidden();
    return a;
  }

  async stops(trx: TenantTrx, routeId: string): Promise<StopRow[]> {
    return trx
      .selectFrom('app.route_stop')
      .select([
        'id',
        'seq',
        'name',
        'latitude',
        'longitude',
        'radius_m',
        'pickup_time',
        'drop_time',
        'fee_minor',
      ])
      .where('route_id', '=', routeId)
      .where('archived_at', 'is', null)
      .orderBy('seq')
      .execute();
  }

  /** Stops in the order the bus visits them: pickup runs towards school, drop away from it. */
  ordered(stops: StopRow[], direction: 'pickup' | 'drop') {
    return direction === 'pickup' ? stops : [...stops].reverse();
  }

  /** Students riding this route on that run (active assignment, direction matches). */
  async riders(
    trx: TenantTrx,
    routeId: string,
    direction: 'pickup' | 'drop',
    date: string,
    stopId?: string,
  ) {
    let q = trx
      .selectFrom('app.transport_assignment as a')
      .innerJoin('app.student as s', 's.id', 'a.student_id')
      .select(['a.student_id', 'a.stop_id', 's.full_name'])
      .where('a.route_id', '=', routeId)
      .where('a.ends_on', 'is', null)
      .where('a.starts_on', '<=', date)
      .where('a.direction', 'in', ['both', direction])
      .where('s.status', '=', 'active');
    if (stopId) q = q.where('a.stop_id', '=', stopId);
    return q.orderBy('s.full_name').execute();
  }

  async trip(trx: TenantTrx, id: string, lock = false): Promise<TripRow> {
    const q = trx.selectFrom('app.trip').selectAll().where('id', '=', id);
    const t = await (lock ? q.forUpdate() : q).executeTakeFirst();
    if (!t) throw notFound('Trip');
    return t;
  }

  /** Alerts the families at `stop` that the bus is on its way (deduplicated per trip). */
  async queueApproaching(
    ctx: RequestContext,
    trx: TenantTrx,
    route: RouteRow,
    trip: TripRow,
    stop: StopRow,
    previous: string,
  ) {
    const riders = await this.riders(trx, route.id, trip.direction, trip.on_date, stop.id);
    if (!riders.length) return 0;
    return this.notifications.queueForGuardians(
      trx,
      requireTenant(ctx).tenantId,
      riders.map((r) => ({
        studentId: r.student_id,
        kind: 'bus_approaching' as const,
        params: {
          org: requireTenant(ctx).name,
          route: route.name,
          direction: trip.direction,
          stop: stop.name,
          previous,
        },
        dedupeKey: `bus_approaching:${trip.id}:${stop.id}:${r.student_id}`,
        channels: ['in_app', 'push'] as const,
      })),
    );
  }

  /**
   * Stores fixes for a running trip, moves its last position forward, and detects stop
   * arrivals and departures in time order. Returns the live events to publish after
   * commit and how many alerts were queued.
   */
  async applyFixes(
    ctx: RequestContext,
    trx: TenantTrx,
    trip: TripRow,
    fixes: Fix[],
  ): Promise<{ events: LiveEvent[]; alerts: number; stored: number }> {
    const tenantId = requireTenant(ctx).tenantId;
    const sorted = [...fixes].sort((a, b) => a.at.getTime() - b.at.getTime());
    const inserted = await trx
      .insertInto('app.trip_position')
      .values(
        sorted.map((f) => ({
          tenant_id: tenantId,
          trip_id: trip.id,
          recorded_at: f.at,
          latitude: f.latitude,
          longitude: f.longitude,
          speed_kmh: f.speedKmh ?? null,
          heading: f.heading ?? null,
          accuracy_m: f.accuracyM ?? null,
        })),
      )
      .onConflict((oc) => oc.columns(['tenant_id', 'trip_id', 'recorded_at']).doNothing())
      .returning('recorded_at')
      .execute();
    // Only fixes newer than the trip's last move it on; late arrivals from an offline queue
    // are kept for the record but do not move the bus backwards.
    const newer = sorted.filter(
      (f) => !trip.last_position_at || f.at.getTime() > trip.last_position_at.getTime(),
    );
    const events: LiveEvent[] = [];
    let alerts = 0;
    if (!newer.length) return { events, alerts, stored: inserted.length };

    const route = await this.route(trx, trip.route_id);
    const order = this.ordered(await this.stops(trx, route.id), trip.direction);
    const seen = await trx
      .selectFrom('app.trip_stop_event')
      .select(['stop_id', 'kind'])
      .where('trip_id', '=', trip.id)
      .execute();
    const arrived = new Set(seen.filter((e) => e.kind === 'arrived').map((e) => e.stop_id));
    const departed = new Set(seen.filter((e) => e.kind === 'departed').map((e) => e.stop_id));
    const mark = async (stop: StopRow, kind: 'arrived' | 'departed', at: Date) => {
      await trx
        .insertInto('app.trip_stop_event')
        .values({ tenant_id: tenantId, trip_id: trip.id, stop_id: stop.id, kind, at })
        .onConflict((oc) => oc.columns(['tenant_id', 'trip_id', 'stop_id', 'kind']).doNothing())
        .execute();
      events.push({ type: 'stop', tripId: trip.id, stopId: stop.id, kind, at: at.toISOString() });
    };

    for (const f of newer) {
      if ((f.accuracyM ?? 0) > MAX_ACCURACY_FOR_STOPS_M) continue;
      const here = { lat: f.latitude, lng: f.longitude };
      // Leaving a stop the bus was at.
      for (const s of order)
        if (arrived.has(s.id) && !departed.has(s.id))
          if (distanceM(here, { lat: s.latitude, lng: s.longitude }) > s.radius_m) {
            departed.add(s.id);
            await mark(s, 'departed', f.at);
          }
      // Reaching a stop: its arrival alerts the families at the next stop.
      for (let i = 0; i < order.length; i++) {
        const s = order[i]!;
        if (arrived.has(s.id)) continue;
        if (distanceM(here, { lat: s.latitude, lng: s.longitude }) > s.radius_m) continue;
        arrived.add(s.id);
        await mark(s, 'arrived', f.at);
        const next = order[i + 1];
        if (next) alerts += await this.queueApproaching(ctx, trx, route, trip, next, s.name);
      }
    }

    const last = newer[newer.length - 1]!;
    await trx
      .updateTable('app.trip')
      .set({
        last_latitude: last.latitude,
        last_longitude: last.longitude,
        last_speed_kmh: last.speedKmh ?? null,
        last_heading: last.heading ?? null,
        last_accuracy_m: last.accuracyM ?? null,
        last_position_at: last.at,
      })
      .where('id', '=', trip.id)
      .execute();
    if (trip.vehicle_id)
      await trx
        .updateTable('app.vehicle')
        .set({
          last_latitude: last.latitude,
          last_longitude: last.longitude,
          last_position_at: last.at,
        })
        .where('id', '=', trip.vehicle_id)
        .execute();
    events.unshift({
      type: 'position',
      tripId: trip.id,
      latitude: last.latitude,
      longitude: last.longitude,
      speedKmh: last.speedKmh ?? null,
      heading: last.heading ?? null,
      recordedAt: last.at.toISOString(),
      acceptedAt: new Date().toISOString(),
    });
    return { events, alerts, stored: inserted.length };
  }
}
