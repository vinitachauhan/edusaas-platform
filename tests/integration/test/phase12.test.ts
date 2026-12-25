import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeviceClient, DeviceRequestError, parseAttlog } from '@edusaas/devices';
import { TransportClockService } from '../../../apps/api/src/transport/transport-clock.service';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import {
  api,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const TZ = 'Asia/Kolkata';
const DAY = 86_400_000;
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const minuteIn = (tz: string) => {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (t: string) => Number(p.find((x) => x.type === t)!.value);
  return get('hour') * 60 + get('minute');
};
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** Three stops about 1.1 km apart going north; the bus starts 2 km south of the first. */
const STOPS = [
  { name: 'Lake Road', latitude: 19.0, longitude: 72.8 },
  { name: 'Market', latitude: 19.01, longitude: 72.8 },
  { name: 'Temple Street', latitude: 19.02, longitude: 72.8 },
];
const away = { latitude: 18.98, longitude: 72.8 };
/** Proposed in ADR 0014 section 2: accepted fix to every open stream, p95. */
const SERVER_P95_MS = 1000;

type StreamEvent = { type: string; data: Record<string, unknown>; at: number };

/**
 * Phase 12 (ADR 0014): transport with live bus location and alerts, hostel, library,
 * inventory, and devices posting attendance through the same guarded API.
 */
describe('Phase 12: transport, hostel, library, inventory and devices', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let driver: Client;
  let driverToken: string;
  let parent: Client; // the child's mother
  let parentToken: string;
  let otherParent: Client; // the north-branch student's father: no child on the route
  let otherParentToken: string;
  const today = todayIn(TZ);
  const ids = {} as Record<string, string>;
  let stream: Awaited<ReturnType<typeof openStream>>;

  const sys = <T>(fn: Parameters<World['regions']['in']['asSystem']>[1]) =>
    world.regions.in.asSystem(school.tenantId, fn) as Promise<T>;
  const url = (path: string) => `${world.regions.in.url}${path}`;

  async function guardian(studentId: string, name: string, email: string) {
    await owner
      .post(`/v1/students/${studentId}/guardians`, {
        guardian: { fullName: name, email },
        relationship: 'mother',
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${studentId}`).expect(200);
    const g = (s.body.guardians as { id: string; fullName: string }[]).find(
      (x) => x.fullName === name,
    )!;
    await owner.post(`/v1/guardians/${g.id}/invite`, { identifier: email }).expect(201);
    const token = await regionSession(world, await otpLogin(world, email), 'in');
    return { client: api(world, 'in', token, school.tenantId), token };
  }

  const notes = (kind: string, studentId: string) =>
    sys<{ params: Record<string, string> }[]>((trx) =>
      trx
        .selectFrom('app.notification')
        .select('params')
        .where('kind', '=', kind as never)
        .where('channel', '=', 'in_app')
        .where('student_id', '=', studentId)
        .execute(),
    );

  const balanceOf = async (key: string) => {
    const rows = await sys<{ amount: string | null }[]>((trx) =>
      trx
        .selectFrom('app.ledger_posting as p')
        .innerJoin('app.ledger_account as a', 'a.id', 'p.account_id')
        .select((eb) => eb.fn.sum<string>('p.amount_minor').as('amount'))
        .where('a.key', '=', key)
        .execute(),
    );
    return Number(rows[0]?.amount ?? 0);
  };

  /** Opens a trip's event stream the way the web client does: fetch, read the body. */
  async function openStream(token: string, tripId: string) {
    const ctrl = new AbortController();
    const res = await fetch(url(`/v1/transport/trips/${tripId}/stream`), {
      headers: { authorization: `Bearer ${token}`, 'x-tenant-id': school.tenantId },
      signal: ctrl.signal,
    });
    const events: StreamEvent[] = [];
    let waiters: (() => void)[] = [];
    let ended = false;
    if (res.ok) {
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = '';
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i: number;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const chunk = buf.slice(0, i);
              buf = buf.slice(i + 2);
              const type = /^event: (.+)$/m.exec(chunk)?.[1];
              const data = /^data: (.+)$/m.exec(chunk)?.[1];
              if (type && data) {
                events.push({ type, data: JSON.parse(data), at: performance.now() });
                waiters.forEach((w) => w());
              }
            }
          }
        } catch {
          // aborted
        }
        ended = true;
        waiters.forEach((w) => w());
      })();
    }
    const next = (pred: (e: StreamEvent) => boolean, from = 0, ms = 5000) =>
      new Promise<StreamEvent>((resolve, reject) => {
        const check = () => {
          const hit = events.slice(from).find(pred);
          if (hit) {
            waiters = waiters.filter((w) => w !== check);
            clearTimeout(timer);
            resolve(hit);
          } else if (ended) {
            clearTimeout(timer);
            reject(new Error('stream ended'));
          }
        };
        const timer = setTimeout(() => reject(new Error('timed out waiting for event')), ms);
        waiters.push(check);
        check();
      });
    return {
      status: res.status,
      events,
      next,
      ended: () => ended,
      close: () => ctrl.abort(),
    };
  }

  const fix = (p: { latitude: number; longitude: number }, at = new Date()) => ({
    ...p,
    at: at.toISOString(),
    speedKmh: 30,
    heading: 0,
    accuracyM: 10,
  });

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(world.regions.in, 'p12school', 'owner@p12school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    await sys((trx) =>
      trx
        .updateTable('app.branch')
        .set({ working_days: [1, 2, 3, 4, 5, 6, 7] })
        .execute(),
    );
    // Device punches land whenever the suite runs; a register locked at 18:00 would refuse them.
    await sys((trx) =>
      trx
        .insertInto('app.attendance_setting')
        .values({ tenant_id: school.tenantId, daily_lock_time: '23:59' })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ daily_lock_time: '23:59' }))
        .execute(),
    );
    await owner
      .post('/v1/academic-years', {
        name: 'This year',
        startsOn: addDays(today, -400),
        endsOn: addDays(today, 200),
        isCurrent: true,
      })
      .expect(201);
    const staff = async (fullName: string, email: string) =>
      (
        await owner
          .post('/v1/staff', { fullName, email, branchId: school.mainBranch, subjectIds: [] })
          .expect(201)
      ).body.id as string;
    ids.dev = await staff('Dev Singh', 'dev@p12school.test');
    ids.sunil = await staff('Sunil Das', 'sunil@p12school.test');
    await owner
      .post(`/v1/staff/${ids.dev}/invite`, {
        roleId: school.roleIds.driver,
        scope: { type: 'self' },
        identifier: 'dev@p12school.test',
      })
      .expect(201);
    driverToken = await regionSession(world, await otpLogin(world, 'dev@p12school.test'), 'in');
    driver = api(world, 'in', driverToken, school.tenantId);
    ({ client: parent, token: parentToken } = await guardian(
      school.child,
      'Asha Rao',
      'asha@p12school.test',
    ));
    ({ client: otherParent, token: otherParentToken } = await guardian(
      school.classmate,
      'Vikram Sen',
      'vikram@p12school.test',
    ));
  }, 120_000);
  afterAll(async () => {
    await world?.close();
  });

  describe('roles and plan', () => {
    it('new schools get the driver, transport manager, warden and librarian roles', () => {
      for (const key of ['driver', 'transport_manager', 'warden', 'librarian'])
        expect(school.roleIds[key], key).toBeTruthy();
    });

    it('the managing roles can read branch names for their screens; the driver cannot', async () => {
      const rows = await sys<{ role_id: string }[]>((trx) =>
        trx
          .selectFrom('app.role_permission')
          .select('role_id')
          .where('permission_key', '=', 'org.structure.view')
          .execute(),
      );
      const holders = new Set(rows.map((r) => r.role_id));
      for (const key of ['transport_manager', 'warden', 'librarian'])
        expect(holders.has(school.roleIds[key]!), key).toBe(true);
      expect(holders.has(school.roleIds.driver!)).toBe(false);
    });

    it('transport, hostel, library and inventory are Enterprise modules', async () => {
      const resolver = world.regions.in.app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ enabled_modules: ['core', 'people', 'attendance', 'fees', 'timetable'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        for (const path of [
          '/v1/transport/routes',
          '/v1/hostel/hostels',
          '/v1/library/loans',
          '/v1/inventory/items',
        ])
          expect((await owner.get(path).expect(403)).body.error.code, path).toBe(
            'module_not_in_plan',
          );
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ enabled_modules: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });
  });

  describe('transport', () => {
    it('sets up a vehicle, a route with stops and a driver, and assigns riders', async () => {
      ids.vehicle = (
        await owner
          .post('/v1/transport/vehicles', {
            branchId: school.mainBranch,
            registrationNo: 'mh01ab1234',
            capacity: 40,
          })
          .expect(201)
      ).body.vehicle.id;
      expect(
        (
          await owner
            .post('/v1/transport/vehicles', {
              branchId: school.mainBranch,
              registrationNo: 'MH01AB1234',
              capacity: 40,
            })
            .expect(409)
        ).body.error.code,
      ).toBe('vehicle_exists');
      ids.route = (
        await owner
          .post('/v1/transport/routes', {
            branchId: school.mainBranch,
            name: 'Route 1',
            vehicleId: ids.vehicle,
            driverStaffId: ids.dev,
            feeMinor: 1500_00,
          })
          .expect(201)
      ).body.route.id;
      const stops = await owner
        .put(`/v1/transport/routes/${ids.route}/stops`, {
          stops: STOPS.map((s, i) => ({
            ...s,
            radiusM: 150,
            pickupTime: `07:${String(10 + i * 5).padStart(2, '0')}`,
            // The last stop is further out and costs more.
            feeMinor: i === 2 ? 2000_00 : null,
          })),
        })
        .expect(200);
      ids.stop1 = stops.body.stops[0].id;
      ids.stop2 = stops.body.stops[1].id;
      ids.stop3 = stops.body.stops[2].id;
      ids.childAssignment = (
        await owner
          .post('/v1/transport/assignments', {
            studentId: school.child,
            routeId: ids.route,
            stopId: ids.stop3,
            startsOn: addDays(today, -30),
          })
          .expect(201)
      ).body.assignmentId;
      await owner
        .post('/v1/transport/assignments', {
          studentId: school.classmate,
          routeId: ids.route,
          stopId: ids.stop2,
          direction: 'pickup',
          startsOn: addDays(today, -30),
        })
        .expect(201);
      // A student in another branch cannot ride this branch's route.
      expect(
        (
          await owner
            .post('/v1/transport/assignments', {
              studentId: school.northStudent,
              routeId: ids.route,
              stopId: ids.stop1,
              startsOn: today,
            })
            .expect(400)
        ).body.error.code,
      ).toBe('other_branch');
      // A stop with riders cannot be removed.
      expect(
        (
          await owner
            .put(`/v1/transport/routes/${ids.route}/stops`, {
              stops: [{ id: ids.stop1, ...STOPS[0] }],
            })
            .expect(409)
        ).body.error.code,
      ).toBe('stop_in_use');
      // Choosing a driver needs names at the branch, not the staff directory.
      const crew = await owner.get(`/v1/transport/crew?branchId=${school.mainBranch}`).expect(200);
      expect(crew.body.staff.map((s: { id: string }) => s.id)).toContain(ids.dev);
      expect(Object.keys(crew.body.staff[0]).sort()).toEqual(['employeeNo', 'id', 'name']);
      await driver.get(`/v1/transport/crew?branchId=${school.mainBranch}`).expect(403);
    });

    it('drivers see their own routes; parents see only their child’s', async () => {
      const drive = await driver.get('/v1/transport/drive').expect(200);
      expect(drive.body.routes.map((r: { id: string }) => r.id)).toEqual([ids.route]);
      const mine = await parent.get('/v1/transport/mine').expect(200);
      expect(mine.body.children).toEqual([
        expect.objectContaining({
          studentId: school.child,
          routeId: ids.route,
          stopName: 'Temple Street',
          pickupTime: '07:20',
        }),
      ]);
      const route = await parent.get(`/v1/transport/routes/${ids.route}`).expect(200);
      expect(route.body.access).toBe('family');
      // Families get the stops and the crew, not the other riders.
      expect(route.body.riders).toEqual([]);
      expect(route.body.driver.name).toBe('Dev Singh');
      // Neither can manage it.
      await driver.post('/v1/transport/routes/' + ids.route + '/bill', {}).expect(403);
      await parent.put(`/v1/transport/routes/${ids.route}/stops`, { stops: [] }).expect(403);
    });

    it(`the driver's fixes reach the parent's open stream within ${SERVER_P95_MS} ms (p95)`, async () => {
      const started = await driver
        .post('/v1/transport/trips', { routeId: ids.route, direction: 'pickup' })
        .expect(201);
      ids.trip = started.body.trip.id;
      expect(started.body.trip.source).toBe('app');
      await driver
        .post('/v1/transport/trips', { routeId: ids.route, direction: 'pickup' })
        .expect(409);
      // Setting off alerts the first stop's families: nobody rides from Lake Road.
      await world.regions.in.notifications.idle();

      stream = await openStream(parentToken, ids.trip!);
      expect(stream.status).toBe(200);
      const snap = await stream.next((e) => e.type === 'snapshot');
      expect((snap.data.trip as { status: string }).status).toBe('running');
      expect((snap.data.stops as { name: string }[]).map((s) => s.name)).toEqual(
        STOPS.map((s) => s.name),
      );

      // The classmate rides this pickup run from Market, so their father may watch it too;
      // a parent with no child on the route cannot.
      const other = await openStream(otherParentToken, ids.trip!);
      expect(other.status).toBe(200);
      other.close();
      expect(
        (await otherParent.get(`/v1/transport/trips/${ids.trip}/live`).expect(200)).body.trip
          .status,
      ).toBe('running');
      const north = await guardian(school.northStudent, 'Nadia Khan', 'nadia@p12school.test');
      expect((await openStream(north.token, ids.trip!)).status).toBe(404);
      await north.client.get(`/v1/transport/trips/${ids.trip}/live`).expect(404);

      // Twenty fixes approaching from the south, each timed from the POST to the stream.
      const samples: number[] = [];
      const t0 = Date.now() - 60_000;
      for (let i = 0; i < 20; i++) {
        const from = stream.events.length;
        const p = {
          latitude: away.latitude + (i * (STOPS[0]!.latitude - 0.002 - away.latitude)) / 20,
          longitude: away.longitude,
        };
        const sent = performance.now();
        await driver
          .post('/v1/transport/positions', {
            tripId: ids.trip,
            fixes: [fix(p, new Date(t0 + i * 1000))],
          })
          .expect(200);
        const got = await stream.next((e) => e.type === 'position', from);
        samples.push(got.at - sent);
      }
      samples.sort((a, b) => a - b);
      const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
      console.info(
        `[phase12] fix to stream: p50 ${samples[9]!.toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${samples[19]!.toFixed(1)} ms`,
      );
      expect(p95).toBeLessThanOrEqual(SERVER_P95_MS);

      // Reaching Lake Road tells the families at the next stop, Market.
      let from = stream.events.length;
      await driver
        .post('/v1/transport/positions', {
          tripId: ids.trip,
          fixes: [fix(STOPS[0]!, new Date(t0 + 30_000))],
        })
        .expect(200);
      const arrived = await stream.next((e) => e.type === 'stop', from);
      expect(arrived.data).toMatchObject({ stopId: ids.stop1, kind: 'arrived' });
      await world.regions.in.notifications.idle();
      expect((await notes('bus_approaching', school.classmate)).map((n) => n.params.stop)).toEqual([
        'Market',
      ]);
      expect(await notes('bus_approaching', school.child)).toEqual([]);

      // A late fix from an offline queue is stored but does not move the bus back.
      from = stream.events.length;
      const late = await driver
        .post('/v1/transport/positions', {
          tripId: ids.trip,
          fixes: [fix(away, new Date(t0 + 500))],
        })
        .expect(200);
      expect(late.body.stored).toBe(1);
      const live = await parent.get(`/v1/transport/trips/${ids.trip}/live`).expect(200);
      expect(live.body.trip.position.latitude).toBe(STOPS[0]!.latitude);
      expect(live.body.stops[0].arrivedAt).toBeTruthy();
      // ...and nothing was sent to the open streams for it.
      expect(stream.events.slice(from).filter((e) => e.type === 'position')).toEqual([]);
    });

    it('a GPS tracker on the bus feeds the same trip through the device adapter', async () => {
      const reg = await owner
        .post('/v1/devices', {
          branchId: school.mainBranch,
          name: 'Bus 1 tracker',
          kind: 'gps',
          vendor: 'Generic OsmAnd',
          vehicleId: ids.vehicle,
        })
        .expect(201);
      expect(reg.body.key).toMatch(/^edd_[a-z0-9]{8}_[A-Za-z0-9_-]{43}$/);
      const tracker = new DeviceClient({
        baseUrl: world.regions.in.url,
        tenantId: school.tenantId,
        key: reg.body.key,
      });
      const from = stream.events.length;
      // Departing Lake Road and arriving at Market: the child's family (Temple Street) hears.
      const r = await tracker.pushFixes([
        fix({ latitude: 19.005, longitude: 72.8 }, new Date(Date.now() - 20_000)),
        fix(STOPS[1]!, new Date(Date.now() - 10_000)),
      ]);
      expect(r.stored).toBe(2);
      const kinds = [
        await stream.next((e) => e.type === 'stop' && e.data.kind === 'departed', from),
        await stream.next((e) => e.type === 'stop' && e.data.stopId === ids.stop2, from),
      ];
      expect(kinds.map((k) => k.data.stopId)).toEqual([ids.stop1, ids.stop2]);
      await world.regions.in.notifications.idle();
      expect((await notes('bus_approaching', school.child)).map((n) => n.params)).toEqual([
        expect.objectContaining({ stop: 'Temple Street', previous: 'Market', route: 'Route 1' }),
      ]);
      // A tracker cannot post punches (it holds no attendance grant, so the guard refuses
      // it) or reach any route not marked for devices.
      const asTracker = (path: string) =>
        fetch(url(path), {
          headers: { authorization: `Device ${reg.body.key}`, 'x-tenant-id': school.tenantId },
        });
      expect((await asTracker('/v1/students')).status).toBe(401);
      await expect(
        tracker.pushPunches([{ code: 'x', at: new Date().toISOString(), direction: 'in' }]),
      ).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    });

    it('boarding marks notify the family; ending the trip closes the stream', async () => {
      await driver
        .post(`/v1/transport/trips/${ids.trip}/boarding`, {
          studentId: school.child,
          event: 'boarded',
        })
        .expect(201);
      // A second tap is a no-op.
      expect(
        (
          await driver
            .post(`/v1/transport/trips/${ids.trip}/boarding`, {
              studentId: school.child,
              event: 'boarded',
            })
            .expect(201)
        ).body.recorded,
      ).toBe(false);
      expect(
        (
          await driver
            .post(`/v1/transport/trips/${ids.trip}/boarding`, {
              studentId: school.northStudent,
              event: 'boarded',
            })
            .expect(400)
        ).body.error.code,
      ).toBe('not_on_route');
      await world.regions.in.notifications.idle();
      expect((await notes('bus_boarding', school.child)).map((n) => n.params)).toEqual([
        expect.objectContaining({ event: 'boarded the bus', stop: 'Temple Street' }),
      ]);
      const from = stream.events.length;
      await driver.post(`/v1/transport/trips/${ids.trip}/end`, {}).expect(200);
      await stream.next((e) => e.type === 'status' && e.data.status === 'completed', from);
      await new Promise((r) => setTimeout(r, 50));
      expect(stream.ended()).toBe(true);
      // Afterwards families see the trip but not where the bus is.
      const after = await parent.get(`/v1/transport/trips/${ids.trip}/live`).expect(200);
      expect(after.body.trip.status).toBe('completed');
      expect(after.body.trip.position).toBeNull();
      await driver
        .post('/v1/transport/positions', { tripId: ids.trip, fixes: [fix(STOPS[2]!)] })
        .expect(409);
    });

    it('bills the period once per rider at the stop fee, else the route fee', async () => {
      const bill = { periodLabel: 'Term 1', dueOn: addDays(today, 15) };
      const first = await owner.post(`/v1/transport/routes/${ids.route}/bill`, bill).expect(200);
      expect(first.body).toEqual({ created: 2, skipped: 0, totalMinor: 2000_00 + 1500_00 });
      const again = await owner.post(`/v1/transport/routes/${ids.route}/bill`, bill).expect(200);
      expect(again.body).toEqual({ created: 0, skipped: 2, totalMinor: 0 });
      const inv = await sys<{ title: string; gross_minor: string }[]>((trx) =>
        trx
          .selectFrom('app.fee_invoice')
          .select(['title', 'gross_minor'])
          .where('student_id', '=', school.child)
          .execute(),
      );
      expect(inv).toEqual([{ title: 'Transport: Route 1 (Term 1)', gross_minor: '200000' }]);
      expect(await balanceOf('receivable')).toBe(3500_00);
    });

    it('the clock closes trips left running and prunes old positions', async () => {
      const t = await sys<{ id: string }>((trx) =>
        trx
          .insertInto('app.trip')
          .values({
            tenant_id: school.tenantId,
            route_id: ids.route!,
            vehicle_id: ids.vehicle,
            direction: 'drop',
            on_date: addDays(today, -1),
            source: 'console',
            started_at: new Date(Date.now() - 13 * 3_600_000),
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      );
      await sys((trx) =>
        trx
          .insertInto('app.trip_position')
          .values({
            tenant_id: school.tenantId,
            trip_id: t.id,
            recorded_at: new Date(Date.now() - 40 * DAY),
            received_at: new Date(Date.now() - 40 * DAY),
            latitude: 19,
            longitude: 72.8,
          } as never)
          .execute(),
      );
      const out = await world.regions.in.app.get(TransportClockService).tick();
      expect(out).toMatchObject({ closed: 1, pruned: 1, failed: 0 });
      const row = await sys<{ status: string }>((trx) =>
        trx
          .selectFrom('app.trip')
          .select('status')
          .where('id', '=', t.id)
          .executeTakeFirstOrThrow(),
      );
      expect(row.status).toBe('completed');
    });
  });

  describe('devices post attendance through the guarded API', () => {
    let terminal: DeviceClient;
    let key: string;

    it('registers a terminal; its key is shown once and stored only as a hash', async () => {
      const reg = await owner
        .post('/v1/devices', {
          branchId: school.mainBranch,
          name: 'Front gate reader',
          kind: 'attendance',
          vendor: 'ZKTeco',
        })
        .expect(201);
      key = reg.body.key;
      ids.terminal = reg.body.device.id;
      const list = await owner.get('/v1/devices').expect(200);
      expect(JSON.stringify(list.body)).not.toContain(key);
      expect(list.body.devices.find((d: { id: string }) => d.id === ids.terminal)).toMatchObject({
        keyPrefix: key.slice(4, 12),
        lastSeenAt: null,
      });
      const stored = await sys<{ key_hash: Buffer }>((trx) =>
        trx
          .selectFrom('app.device')
          .select('key_hash')
          .where('id', '=', ids.terminal!)
          .executeTakeFirstOrThrow(),
      );
      expect(stored.key_hash.toString('utf8')).not.toContain(key.slice(13));
      terminal = new DeviceClient({
        baseUrl: world.regions.in.url,
        tenantId: school.tenantId,
        key,
        backoffMs: 1,
      });
      await owner
        .put('/v1/devices/enrolments', {
          branchId: school.mainBranch,
          code: '1001',
          studentId: school.child,
        })
        .expect(200);
      await owner
        .put('/v1/devices/enrolments', {
          branchId: school.mainBranch,
          code: '2001',
          staffId: ids.sunil,
        })
        .expect(200);
      // A north-branch student cannot be enrolled at the main gate.
      await owner
        .put('/v1/devices/enrolments', {
          branchId: school.mainBranch,
          code: '1002',
          studentId: school.northStudent,
        })
        .expect(400);
    });

    it('an ATTLOG upload marks the student present and the staff member in and out', async () => {
      const span = Math.max(2, Math.min(60, minuteIn(TZ) - 2));
      const at = (minsAgo: number) => {
        const d = new Date(Date.now() - minsAgo * 60_000);
        // ATTLOG holds the terminal's local wall-clock time.
        const local = new Intl.DateTimeFormat('sv-SE', {
          timeZone: TZ,
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hourCycle: 'h23',
        }).format(d);
        return local;
      };
      const log = [
        `1001\t${at(1)}\t1\t0\t0\t0`,
        `2001\t${at(span + 1)}\t1\t0\t0\t0`,
        `2001\t${at(1)}\t1\t1\t0\t0`,
        `9999\t${at(1)}\t1\t0\t0\t0`,
      ].join('\r\n');
      const parsed = parseAttlog(log, '+05:30');
      expect(parsed.rejected).toEqual([]);
      const r = await terminal.pushPunches(parsed.items);
      expect(r.counts).toEqual({ applied: 3, unknown_code: 1 });
      expect(
        r.results
          .filter((x) => x.result === 'applied')
          .map((x) => x.who)
          .sort(),
      ).toEqual(['staff', 'staff', 'student']);
      const rec = await sys<{ status: string; source: string }>((trx) =>
        trx
          .selectFrom('app.attendance_record as r')
          .innerJoin('app.attendance_session as s', 's.id', 'r.session_id')
          .select(['r.status', 'r.source'])
          .where('r.student_id', '=', school.child)
          .where('s.on_date', '=', today)
          .where('s.kind', '=', 'daily')
          .executeTakeFirstOrThrow(),
      );
      expect(rec).toEqual({ status: 'present', source: 'device' });
      const day = await sys<{
        source: string;
        status: string;
        worked_minutes: number | null;
        check_out_at: Date | null;
      }>((trx) =>
        trx
          .selectFrom('app.staff_attendance')
          .select(['source', 'status', 'worked_minutes', 'check_out_at'])
          .where('staff_id', '=', ids.sunil!)
          .where('on_date', '=', today)
          .executeTakeFirstOrThrow(),
      );
      expect(day.source).toBe('device');
      expect(day.check_out_at).not.toBeNull();
      expect(day.worked_minutes).toBe(span);

      // A retried upload changes nothing.
      const again = await terminal.pushPunches(parsed.items);
      expect(again.counts).toEqual({ duplicate: 4 });
      const punches = await sys<{ n: string }>((trx) =>
        trx
          .selectFrom('app.device_punch')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('device_id', '=', ids.terminal!)
          .executeTakeFirstOrThrow(),
      );
      expect(Number(punches.n)).toBe(4);
      const unknown = await owner
        .get(`/v1/devices/${ids.terminal}/punches?result=unknown_code`)
        .expect(200);
      expect(unknown.body.punches.map((p: { code: string }) => p.code)).toEqual(['9999']);
    });

    it('audits the device as the actor; the guard keeps devices to device routes', async () => {
      const entries = await sys<{ actor_type: string; actor_user_id: string; metadata: unknown }[]>(
        (trx) =>
          trx
            .selectFrom('app.audit_log')
            .select(['actor_type', 'actor_user_id', 'metadata'])
            .where('action', '=', 'devices.punches_received')
            .execute(),
      );
      expect(entries.length).toBeGreaterThanOrEqual(2);
      for (const e of entries) {
        expect(e.actor_type).toBe('device');
        expect(e.actor_user_id).toBe(ids.terminal);
      }
      const attendanceAudit = await sys<{ actor_type: string }[]>((trx) =>
        trx
          .selectFrom('app.audit_log')
          .select('actor_type')
          .where('action', 'like', 'attendance.%')
          .where('actor_user_id', '=', ids.terminal!)
          .execute(),
      );
      expect(attendanceAudit.every((a) => a.actor_type === 'device')).toBe(true);

      const raw = (path: string, init: RequestInit = {}, tenant = school.tenantId) =>
        fetch(url(path), {
          ...init,
          headers: {
            authorization: `Device ${key}`,
            'x-tenant-id': tenant,
            'content-type': 'application/json',
          },
        });
      // Not a device route.
      expect((await raw('/v1/hr/me')).status).toBe(401);
      expect((await raw('/v1/attendance/scan', { method: 'POST', body: '{}' })).status).toBe(401);
      // Another organisation does not know the key.
      const other = await seedSchool(world.regions.in, 'p12other', 'owner@p12other.test');
      expect(
        (
          await raw(
            '/v1/devices/punches',
            { method: 'POST', body: JSON.stringify({ punches: [] }) },
            other.tenantId,
          )
        ).status,
      ).toBe(401);
      // A person cannot post punches as if they were a device.
      expect(
        (
          await owner
            .post('/v1/devices/punches', {
              punches: [{ code: '1001', at: new Date().toISOString() }],
            })
            .expect(403)
        ).body.error.code,
      ).toBe('device_only');
      // Without the attendance module the device is refused like anyone else.
      const resolver = world.regions.in.app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ enabled_modules: ['core', 'people'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        await expect(
          terminal.pushPunches([{ code: '1001', at: new Date().toISOString(), direction: 'in' }]),
        ).rejects.toMatchObject({ status: 403, code: 'module_not_in_plan' });
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ enabled_modules: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });

    it('rotating the key cuts the old one off; revoking cuts the device off', async () => {
      const rot = await owner.post(`/v1/devices/${ids.terminal}/rotate`).expect(200);
      expect(rot.body.key).not.toBe(key);
      await expect(
        terminal.pushPunches([{ code: '1001', at: new Date().toISOString(), direction: 'in' }]),
      ).rejects.toBeInstanceOf(DeviceRequestError);
      const fresh = new DeviceClient({
        baseUrl: world.regions.in.url,
        tenantId: school.tenantId,
        key: rot.body.key,
      });
      const ok = await fresh.pushPunches([
        { code: '1001', at: new Date(Date.now() - 30_000).toISOString(), direction: 'in' },
      ]);
      expect(ok.counts).toEqual({ applied: 1 });
      await owner.post(`/v1/devices/${ids.terminal}/revoke`).expect(200);
      await expect(
        fresh.pushPunches([{ code: '1001', at: new Date().toISOString(), direction: 'in' }]),
      ).rejects.toMatchObject({ status: 401 });
    });
  });

  describe('hostel', () => {
    it('rooms, beds and one bed per student', async () => {
      ids.hostel = (
        await owner
          .post('/v1/hostel/hostels', {
            branchId: school.mainBranch,
            name: 'Ganga House',
            kind: 'mixed',
          })
          .expect(201)
      ).body.hostel.id;
      await owner
        .post(`/v1/hostel/hostels/${ids.hostel}/rooms`, { name: '101', feeMinor: 9000_00, beds: 2 })
        .expect(201);
      const h = await owner.get(`/v1/hostel/hostels/${ids.hostel}`).expect(200);
      const [bedA, bedB] = h.body.rooms[0].beds as { id: string; label: string }[];
      expect([bedA!.label, bedB!.label]).toEqual(['A', 'B']);
      ids.allocation = (
        await owner
          .post('/v1/hostel/allocations', {
            studentId: school.child,
            bedId: bedA!.id,
            startsOn: addDays(today, -10),
          })
          .expect(201)
      ).body.allocationId;
      expect(
        (
          await owner
            .post('/v1/hostel/allocations', {
              studentId: school.classmate,
              bedId: bedA!.id,
              startsOn: today,
            })
            .expect(409)
        ).body.error.code,
      ).toBe('bed_taken');
      await owner
        .post('/v1/hostel/allocations', {
          studentId: school.classmate,
          bedId: bedB!.id,
          startsOn: today,
        })
        .expect(201);
      const list = await owner.get('/v1/hostel/hostels').expect(200);
      expect(list.body.hostels[0]).toMatchObject({ beds: 2, occupied: 2 });
    });

    it('night roll call alerts the family of a student marked absent, once', async () => {
      const roll = await owner
        .get(`/v1/hostel/hostels/${ids.hostel}/roll?date=${today}`)
        .expect(200);
      expect(roll.body.residents.map((r: { studentId: string }) => r.studentId).sort()).toEqual(
        [school.child, school.classmate].sort(),
      );
      const body = {
        date: today,
        session: 'night',
        entries: [
          { studentId: school.child, status: 'absent' },
          { studentId: school.classmate, status: 'present' },
        ],
      };
      expect(
        (await owner.put(`/v1/hostel/hostels/${ids.hostel}/roll`, body).expect(200)).body.absent,
      ).toBe(1);
      await owner.put(`/v1/hostel/hostels/${ids.hostel}/roll`, body).expect(200);
      await world.regions.in.notifications.idle();
      expect((await notes('hostel_absent', school.child)).map((n) => n.params)).toEqual([
        expect.objectContaining({ hostel: 'Ganga House', session: 'night', date: today }),
      ]);
      expect(await notes('hostel_absent', school.classmate)).toEqual([]);
      const mine = await parent.get('/v1/hostel/mine').expect(200);
      expect(mine.body.children).toEqual([
        expect.objectContaining({
          hostel: 'Ganga House',
          room: '101',
          bed: 'A',
          rollCalls: [{ date: today, session: 'night', status: 'absent' }],
        }),
      ]);
      // Families cannot run the hostel.
      await parent.get(`/v1/hostel/hostels/${ids.hostel}`).expect(403);
    });

    it('keeps the hostel visitor log on the visitor table and bills rooms once', async () => {
      const v = await owner
        .post(`/v1/hostel/hostels/${ids.hostel}/visitors`, {
          name: 'Ramesh Rao',
          purpose: 'Visiting his niece',
          studentId: school.child,
          idProof: 'DL 1234',
        })
        .expect(201);
      await owner.post(`/v1/hostel/visitors/${v.body.visitorId}/checkout`).expect(200);
      const log = await owner.get(`/v1/hostel/hostels/${ids.hostel}/visitors`).expect(200);
      expect(log.body.visitors).toEqual([
        expect.objectContaining({ name: 'Ramesh Rao', checkedOutAt: expect.any(String) }),
      ]);
      const bill = { periodLabel: 'December', dueOn: addDays(today, 10) };
      expect(
        (await owner.post(`/v1/hostel/hostels/${ids.hostel}/bill`, bill).expect(200)).body,
      ).toEqual({
        created: 2,
        skipped: 0,
        totalMinor: 18000_00,
      });
      expect(
        (await owner.post(`/v1/hostel/hostels/${ids.hostel}/bill`, bill).expect(200)).body.created,
      ).toBe(0);
    });
  });

  describe('library', () => {
    it('issues within the loan limit and fines a late return through a fee invoice', async () => {
      await owner
        .put('/v1/library/settings', {
          loanDays: 14,
          maxLoans: 2,
          finePerDayMinor: 5_00,
          fineCapMinor: 50_00,
        })
        .expect(200);
      ids.title = (
        await owner
          .post('/v1/library/titles', {
            branchId: school.mainBranch,
            title: 'The Wind in the Willows',
            authors: 'Kenneth Grahame',
            isbn: '978-0-14-062124-3',
            replacementMinor: 400_00,
            copies: [{ accessionNo: 'ACC-1' }, { accessionNo: 'ACC-2' }, { accessionNo: 'ACC-3' }],
          })
          .expect(201)
      ).body.titleId;
      const issue = await owner
        .post('/v1/library/loans', { accessionNo: 'acc-1', studentId: school.child })
        .expect(201);
      expect(issue.body.loan.dueOn).toBe(addDays(today, 14));
      expect(
        (
          await owner
            .post('/v1/library/loans', { accessionNo: 'ACC-1', studentId: school.classmate })
            .expect(409)
        ).body.error.code,
      ).toBe('copy_on_loan');
      await owner
        .post('/v1/library/loans', { accessionNo: 'ACC-2', studentId: school.child })
        .expect(201);
      expect(
        (
          await owner
            .post('/v1/library/loans', { accessionNo: 'ACC-3', studentId: school.child })
            .expect(409)
        ).body.error.code,
      ).toBe('loan_limit');
      const search = await parent.get('/v1/library/titles?q=willows').expect(200);
      expect(search.body.titles[0]).toMatchObject({ copies: 3, available: 1 });

      // Four days late.
      await sys((trx) =>
        trx
          .updateTable('app.library_loan')
          .set({ due_on: addDays(today, -4) })
          .where('id', '=', issue.body.loan.id)
          .execute(),
      );
      const mine = await parent.get('/v1/library/mine').expect(200);
      expect(mine.body.loans.find((l: { id: string }) => l.id === issue.body.loan.id).overdue).toBe(
        true,
      );
      const back = await owner
        .post(`/v1/library/loans/${issue.body.loan.id}/return`, {})
        .expect(200);
      expect(back.body.daysLate).toBe(4);
      expect(back.body.loan).toMatchObject({ fineMinor: 20_00, fineStatus: 'invoiced' });
      const inv = await sys<{ gross_minor: string }>((trx) =>
        trx
          .selectFrom('app.fee_invoice')
          .select('gross_minor')
          .where('id', '=', back.body.loan.fineInvoiceId)
          .executeTakeFirstOrThrow(),
      );
      expect(Number(inv.gross_minor)).toBe(20_00);
      // An invoiced fine is handled in fees, not waived here.
      expect(
        (
          await owner
            .post(`/v1/library/loans/${issue.body.loan.id}/fine`, { action: 'waive', reason: 'x' })
            .expect(409)
        ).body.error.code,
      ).toBe('fine_not_pending');
    });

    it('caps a staff fine and leaves it pending; a lost copy costs its replacement', async () => {
      const loan = await owner
        .post('/v1/library/loans', { accessionNo: 'ACC-3', staffId: ids.sunil })
        .expect(201);
      await sys((trx) =>
        trx
          .updateTable('app.library_loan')
          .set({ due_on: addDays(today, -30) })
          .where('id', '=', loan.body.loan.id)
          .execute(),
      );
      const back = await owner
        .post(`/v1/library/loans/${loan.body.loan.id}/return`, {})
        .expect(200);
      expect(back.body.loan).toMatchObject({ fineMinor: 50_00, fineStatus: 'pending' });
      await owner
        .post(`/v1/library/loans/${loan.body.loan.id}/fine`, { action: 'waive', reason: 'Staff' })
        .expect(200);
      const fines = await owner.get('/v1/library/loans?status=fines').expect(200);
      expect(fines.body.loans).toEqual([]);

      const open = await owner.get(`/v1/library/loans?studentId=${school.child}`).expect(200);
      const acc2 = open.body.loans.find((l: { accessionNo: string }) => l.accessionNo === 'ACC-2');
      const lost = await owner
        .post(`/v1/library/loans/${acc2.id}/return`, { lost: true })
        .expect(200);
      expect(lost.body.loan).toMatchObject({
        outcome: 'lost',
        fineMinor: 400_00,
        fineStatus: 'invoiced',
      });
      const t = await owner.get(`/v1/library/titles/${ids.title}`).expect(200);
      expect(t.body.copies.map((c: { status: string }) => c.status)).toEqual([
        'available',
        'lost',
        'available',
      ]);
    });
  });

  describe('inventory', () => {
    it('purchases add stock and post a balanced ledger entry', async () => {
      const bankBefore = await balanceOf('bank');
      ids.chalk = (
        await owner
          .post('/v1/inventory/items', {
            branchId: school.mainBranch,
            name: 'Chalk box',
            kind: 'consumable',
            unit: 'box',
            reorderLevel: 5,
          })
          .expect(201)
      ).body.item.id;
      ids.projector = (
        await owner
          .post('/v1/inventory/items', {
            branchId: school.mainBranch,
            name: 'Projector',
            kind: 'asset',
          })
          .expect(201)
      ).body.item.id;
      const p = await owner
        .post('/v1/inventory/purchases', {
          branchId: school.mainBranch,
          supplier: 'Sharma Stationers',
          invoiceNo: 'SS/221',
          purchasedOn: today,
          paidFrom: 'bank',
          lines: [
            { itemId: ids.chalk, quantity: 10, unitCostMinor: 25_00 },
            { itemId: ids.projector, quantity: 1, unitCostMinor: 32000_00 },
          ],
        })
        .expect(201);
      expect(p.body.totalMinor).toBe(250_00 + 32000_00);
      expect(await balanceOf('expense:supplies')).toBe(250_00);
      expect(await balanceOf('fixed_assets')).toBe(32000_00);
      expect((await balanceOf('bank')) - bankBefore).toBe(-(250_00 + 32000_00));
      const items = await owner.get('/v1/inventory/items').expect(200);
      expect(items.body.items.find((i: { id: string }) => i.id === ids.chalk)).toMatchObject({
        onHand: 10,
        low: false,
      });
    });

    it('stock never goes below zero, even when two issues race', async () => {
      await owner
        .post(`/v1/inventory/items/${ids.chalk}/movements`, {
          kind: 'issue',
          quantity: 4,
          issuedTo: 'Staff room',
        })
        .expect(201);
      expect(
        (
          await owner
            .post(`/v1/inventory/items/${ids.chalk}/movements`, { kind: 'issue', quantity: 7 })
            .expect(409)
        ).body.error.code,
      ).toBe('insufficient_stock');
      const race = await Promise.all([
        owner.post(`/v1/inventory/items/${ids.chalk}/movements`, { kind: 'issue', quantity: 4 }),
        owner.post(`/v1/inventory/items/${ids.chalk}/movements`, { kind: 'issue', quantity: 4 }),
      ]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
      const m = await owner.get(`/v1/inventory/items/${ids.chalk}/movements`).expect(200);
      expect(m.body.item).toMatchObject({ onHand: 2, low: true });
      // The database itself refuses, whatever the API does.
      await expect(
        sys((trx) =>
          trx
            .insertInto('app.inventory_movement')
            .values({
              tenant_id: school.tenantId,
              item_id: ids.chalk!,
              kind: 'dispose',
              quantity: -3,
              by_user_id: ids.dev!,
            })
            .execute(),
        ),
      ).rejects.toThrow(/inventory_item_on_hand_check/);
      await expect(
        sys((trx) =>
          trx
            .updateTable('app.inventory_movement')
            .set({ quantity: -100 })
            .where('item_id', '=', ids.chalk!)
            .execute(),
        ),
      ).rejects.toThrow(/cannot be changed/);
    });
  });
});
