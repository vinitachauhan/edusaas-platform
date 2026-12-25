import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 12 screens: transport (routes and stops, riders, the parent's live view and
 * the driver app), the hostel (beds, roll call, visitors), the book library (issue and
 * return), inventory purchases and the device registry.
 *
 * APIs are stood in for with page.route; the rules (guards, latency, device ingest,
 * fines, stock that never goes negative) are in tests/integration/test/phase12.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const BRANCH = '00000000-0000-4000-8000-000000001201';
const VEHICLE = '00000000-0000-4000-8000-000000001202';
const ROUTE = '00000000-0000-4000-8000-000000001203';
const STOP_A = '00000000-0000-4000-8000-000000001204';
const STOP_B = '00000000-0000-4000-8000-000000001205';
const STOP_C = '00000000-0000-4000-8000-000000001206';
const TRIP = '00000000-0000-4000-8000-000000001207';
const CHILD = '00000000-0000-4000-8000-000000001208';
const DRIVER = '00000000-0000-4000-8000-000000001209';
const ASSIGNMENT = '00000000-0000-4000-8000-00000000120a';
const HOSTEL = '00000000-0000-4000-8000-00000000120b';
const ROOM = '00000000-0000-4000-8000-00000000120c';
const BED_A = '00000000-0000-4000-8000-00000000120d';
const BED_B = '00000000-0000-4000-8000-00000000120e';
const LOAN = '00000000-0000-4000-8000-00000000120f';
const ITEM = '00000000-0000-4000-8000-000000001210';
const DEVICE = '00000000-0000-4000-8000-000000001211';

const cors = {
  'access-control-allow-origin': WEB,
  'access-control-allow-credentials': 'true',
  'access-control-allow-headers': 'content-type, x-eds-csrf, x-tenant-id, x-file-name, accept',
  'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
};

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
  // WCAG 1.4.10 reflow: nothing pushes the page wider than the screen.
  const width = page.viewportSize()!.width;
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    width,
  );
}

type Handler = (body: unknown, route: Route) => { status?: number; json?: unknown } | undefined;

async function api(page: Page, handlers: Record<string, Handler>) {
  await page.route(`${REGION}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname;
    const handler = handlers[`${req.method()} ${path}`];
    const type = req.headers()['content-type'] ?? '';
    const body =
      type.includes('json') && req.postData()
        ? (JSON.parse(req.postData()!) as unknown)
        : undefined;
    const res = handler?.(body, route) ?? {
      status: 404,
      json: { error: { code: 'not_found', message: 'Not found' } },
    };
    return route.fulfill({
      status: res.status ?? (res.json === undefined ? 204 : 200),
      headers: cors,
      contentType: 'application/json',
      body: res.json === undefined ? '' : JSON.stringify(res.json),
    });
  });
}

const word = (singular: string, plural: string) => ({ singular, plural });
const tenantView = (permissions: Record<string, string[]>) => ({
  tenant: {
    id: TENANT_ID,
    name: 'Sunrise School',
    orgType: 'school',
    subscriptionState: 'active',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    planKey: 'enterprise',
    trialEndsAt: null,
    upgradeRequired: false,
    enabledModules: null,
    terminology: {
      hierarchy: ['class', 'section'],
      kinds: {},
      student: word('Student', 'Students'),
      guardian: word('Parent', 'Parents'),
      staff: word('Staff member', 'Staff'),
      academicYear: word('Academic year', 'Academic years'),
      term: word('Term', 'Terms'),
      lite: false,
    },
  },
  permissions,
  features: {},
  impersonation: null,
});

const structure = {
  orgType: 'school',
  terminology: {},
  overrides: {},
  branches: [{ id: BRANCH, name: 'Main campus', code: null, archived: false }],
  groups: [],
  departments: [],
};

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const stop = (id: string, seq: number, name: string, pickupTime: string) => ({
  id,
  seq,
  name,
  latitude: 19.07 + seq / 100,
  longitude: 72.87,
  radiusM: 150,
  pickupTime,
  dropTime: null,
  feeMinor: null,
});
const STOPS = [
  stop(STOP_A, 1, 'Station Road', '07:10'),
  stop(STOP_B, 2, 'Lake View', '07:20'),
  stop(STOP_C, 3, 'Hill Gate', '07:30'),
];
const routeSummary = {
  id: ROUTE,
  branchId: BRANCH,
  name: 'Route 1',
  code: 'R1',
  vehicleId: VEHICLE,
  driverStaffId: DRIVER,
  attendantStaffId: null,
  feeMinor: 150000,
  archived: false,
};
const trip = (status: string, position: unknown = null) => ({
  id: TRIP,
  routeId: ROUTE,
  direction: 'pickup',
  date: '2026-12-25',
  status,
  source: 'app',
  startedAt: '2026-12-25T01:30:00.000Z',
  endedAt: null,
  position,
});
const routeDetail = (access: string, today: unknown[] = []) => ({
  route: routeSummary,
  access,
  vehicle: { registrationNo: 'MH01AB1234', kind: 'bus', capacity: 40 },
  driver: { name: 'Ramesh Kumar', phone: '+919800000001' },
  attendant: null,
  stops: STOPS,
  riders: [
    {
      assignmentId: ASSIGNMENT,
      studentId: CHILD,
      name: 'Asha Rao',
      admissionNo: 'A-101',
      stopId: STOP_C,
      direction: 'both',
      startsOn: '2026-12-01',
    },
  ],
  today,
});

test.describe('transport', () => {
  test('a transport manager adds a route, edits its stops, adds a rider and bills', async ({
    page,
  }) => {
    await openTenant(page);
    let newRoute: unknown = null;
    let stops: unknown = null;
    let rider: unknown = null;
    let bill: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'transport.manage': ['branch'],
          'transport.view': ['branch'],
          'students.view': ['branch'],
          'org.structure.view': ['branch'],
        }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/transport/vehicles': () => ({
        json: {
          vehicles: [
            {
              id: VEHICLE,
              branchId: BRANCH,
              registrationNo: 'MH01AB1234',
              kind: 'bus',
              capacity: 40,
              archived: false,
            },
          ],
        },
      }),
      'GET /v1/transport/routes': () => ({
        json: { routes: [{ ...routeSummary, access: 'manage', riders: 1 }] },
      }),
      'GET /v1/transport/mine': () => ({ json: { children: [] } }),
      'POST /v1/transport/routes': (b) => {
        newRoute = b;
        return { status: 201, json: { route: { ...routeSummary, id: ROUTE } } };
      },
      [`GET /v1/transport/routes/${ROUTE}`]: () => ({ json: routeDetail('manage') }),
      'GET /v1/transport/crew': () => ({
        json: { staff: [{ id: DRIVER, name: 'Ramesh Kumar', employeeNo: 'E-7' }] },
      }),
      [`PUT /v1/transport/routes/${ROUTE}/stops`]: (b) => {
        stops = b;
        return { json: { stops: STOPS } };
      },
      'GET /v1/students': () => ({
        json: {
          students: [
            {
              id: CHILD,
              fullName: 'Asha Rao',
              admissionNo: 'A-101',
              group: 'Class 5 A',
              branchId: BRANCH,
            },
          ],
        },
      }),
      'POST /v1/transport/assignments': (b) => {
        rider = b;
        return { status: 201, json: { assignmentId: ASSIGNMENT } };
      },
      [`POST /v1/transport/routes/${ROUTE}/bill`]: (b) => {
        bill = b;
        return { json: { created: 1, skipped: 0, totalMinor: 200000 } };
      },
    });

    await page.goto(`${WEB}/transport`);
    await expect(page.getByRole('heading', { name: 'Transport', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Route 1' })).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Route name', { exact: true }).fill('Route 2');
    await page.getByLabel('Vehicle', { exact: true }).selectOption(VEHICLE);
    await page.getByLabel('Fee per billing period', { exact: true }).fill('1500');
    await page.getByRole('button', { name: 'Add route' }).click();
    await expect
      .poll(() => newRoute)
      .toEqual({
        branchId: BRANCH,
        name: 'Route 2',
        code: null,
        vehicleId: VEHICLE,
        feeMinor: 150000,
      });

    await page.getByRole('link', { name: 'Route 1' }).click();
    await expect(page.getByRole('heading', { name: 'Route 1', level: 1 })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Stop 3' })).toBeVisible();
    await expectAccessible(page);

    // Move the last stop up one and save the order.
    await page
      .getByRole('group', { name: 'Stop 3' })
      .getByRole('button', { name: 'Move up' })
      .click();
    await page.getByRole('button', { name: 'Save stops' }).click();
    await expect
      .poll(() => (stops as { stops: { id: string }[] } | null)?.stops.map((s) => s.id))
      .toEqual([STOP_A, STOP_C, STOP_B]);

    await page
      .getByRole('textbox', { name: 'Find a student by name or admission number' })
      .fill('Asha');
    await page.getByRole('button', { name: 'Find' }).click();
    await page.getByRole('button', { name: /^Asha Rao ·/ }).click();
    await page.getByLabel('Stop', { exact: true }).selectOption(STOP_B);
    await page.getByRole('button', { name: 'Add to route' }).click();
    await expect
      .poll(() => rider)
      .toMatchObject({ studentId: CHILD, routeId: ROUTE, stopId: STOP_B, direction: 'both' });

    await page.getByLabel('Billing period', { exact: true }).fill('January 2027');
    await page.getByLabel('Due on', { exact: true }).fill('2027-01-10');
    await page.getByRole('button', { name: 'Raise invoices' }).click();
    await expect(page.getByText('1 invoices raised (₹2,000.00); 0 skipped.')).toBeVisible();
    expect(bill).toEqual({ periodLabel: 'January 2027', dueOn: '2027-01-10' });
  });

  test('a parent watches the bus live and hears when it reaches a stop', async ({ page }) => {
    await openTenant(page);
    const position = {
      latitude: 19.085,
      longitude: 72.87,
      speedKmh: 24,
      heading: 0,
      at: '2026-12-25T01:45:00.000Z',
    };
    const snapshot = (reachedB: boolean) => ({
      trip: trip('running', position),
      route: { id: ROUTE, name: 'Route 1' },
      stops: STOPS.map((s, i) => ({
        ...s,
        arrivedAt: i === 0 || (i === 1 && reachedB) ? '2026-12-25T01:40:00.000Z' : null,
        departedAt: i === 0 ? '2026-12-25T01:41:00.000Z' : null,
      })),
    });
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView({ 'transport.view': ['linked_children'] }) }),
      'GET /v1/transport/routes': () => ({
        json: { routes: [{ ...routeSummary, access: 'family', riders: 0 }] },
      }),
      'GET /v1/transport/mine': () => ({
        json: {
          children: [
            {
              studentId: CHILD,
              name: 'Asha Rao',
              routeId: ROUTE,
              routeName: 'Route 1',
              stopId: STOP_C,
              stopName: 'Hill Gate',
              pickupTime: '07:30',
              dropTime: null,
              direction: 'both',
              runningTrips: [
                { id: TRIP, direction: 'pickup', startedAt: '2026-12-25T01:30:00.000Z' },
              ],
            },
          ],
        },
      }),
      [`GET /v1/transport/trips/${TRIP}/live`]: () => ({ json: snapshot(true) }),
    });
    // The stream: the snapshot, then the bus reaching the second stop.
    await page.route(`${REGION}/v1/transport/trips/${TRIP}/stream`, (route) =>
      route.request().method() === 'OPTIONS'
        ? route.fulfill({ status: 204, headers: cors })
        : route.fulfill({
            status: 200,
            headers: cors,
            contentType: 'text/event-stream',
            body:
              `event: snapshot\ndata: ${JSON.stringify(snapshot(false))}\n\n` +
              `event: stop\ndata: ${JSON.stringify({ type: 'stop', tripId: TRIP, stopId: STOP_B, kind: 'arrived', at: '2026-12-25T01:46:00.000Z' })}\n\n`,
          }),
    );

    await page.goto(`${WEB}/transport`);
    await expect(page.getByText('Asha Rao')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('link', { name: 'Watch the Pickup run live' }).click();
    await expect(page.getByRole('heading', { name: 'Route 1 · Pickup', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Next stop: Hill Gate' })).toBeVisible();
    await expect(
      page.getByRole('status').filter({ hasText: 'The bus reached Lake View' }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('img', { name: /reached 2 of 3 stops; next is Hill Gate/ }),
    ).toBeVisible();
    await expectAccessible(page);
  });

  test('the driver starts a trip, shares location, marks a rider and ends the trip', async ({
    page,
  }) => {
    await page.context().grantPermissions(['geolocation'], { origin: WEB });
    await page.context().setGeolocation({ latitude: 19.08, longitude: 72.87, accuracy: 8 });
    await openTenant(page);
    let running = false;
    let started: unknown = null;
    const fixes: unknown[] = [];
    let boarding: unknown = null;
    let ended = false;
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({ 'transport.track': ['self'], 'transport.view': ['self'] }),
      }),
      'GET /v1/transport/drive': () => ({
        json: { routes: [{ ...routeSummary, today: running ? [trip('running')] : [] }] },
      }),
      [`GET /v1/transport/routes/${ROUTE}`]: () => ({
        json: routeDetail('crew', running ? [trip('running')] : []),
      }),
      'POST /v1/transport/trips': (b) => {
        started = b;
        running = true;
        return { status: 201, json: { trip: trip('running') } };
      },
      'POST /v1/transport/positions': (b) => {
        fixes.push(...(b as { fixes: unknown[] }).fixes);
        return { json: { tripId: TRIP, stored: 1, alerts: 0 } };
      },
      [`POST /v1/transport/trips/${TRIP}/boarding`]: (b) => {
        boarding = b;
        return { status: 201, json: { recorded: true } };
      },
      [`POST /v1/transport/trips/${TRIP}/end`]: () => {
        ended = true;
        running = false;
        return { json: { trip: trip('completed') } };
      },
    });

    await page.goto(`${WEB}/transport/drive`);
    await expect(page.getByRole('heading', { name: 'Driver app', level: 1 })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Start Pickup trip' }).click();
    expect(started).toEqual({ routeId: ROUTE, direction: 'pickup' });
    await expect(page.getByRole('heading', { name: 'Route 1 · Pickup' })).toBeVisible();
    await expect.poll(() => fixes.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(fixes[0]).toMatchObject({ latitude: 19.08, longitude: 72.87, accuracyM: 8 });
    await expect(page.getByText(/all positions sent/)).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Asha Rao got on' }).click();
    await expect.poll(() => boarding).toEqual({ studentId: CHILD, event: 'boarded' });
    await expect(page.getByText('· on the bus')).toBeVisible();

    await page.getByRole('button', { name: 'End trip' }).click();
    await expect.poll(() => ended).toBe(true);
    await expect(page.getByRole('button', { name: 'Start Pickup trip' })).toBeVisible();
  });
});

test.describe('hostel', () => {
  test('a warden takes the night roll call and signs a visitor in', async ({ page }) => {
    await openTenant(page);
    let roll: unknown = null;
    let visitor: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'hostel.manage': ['branch'],
          'hostel.view': ['branch'],
          'students.view': ['branch'],
          'org.structure.view': ['branch'],
        }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/hostel/hostels': () => ({
        json: {
          hostels: [
            {
              id: HOSTEL,
              branchId: BRANCH,
              name: 'Tagore House',
              kind: 'girls',
              wardenStaffId: null,
              archived: false,
              beds: 2,
              occupied: 1,
            },
          ],
        },
      }),
      'GET /v1/hostel/mine': () => ({ json: { children: [] } }),
      [`GET /v1/hostel/hostels/${HOSTEL}`]: () => ({
        json: {
          hostel: { id: HOSTEL, branchId: BRANCH, name: 'Tagore House', kind: 'girls' },
          rooms: [
            {
              id: ROOM,
              name: '101',
              floor: 'First',
              feeMinor: 500000,
              archived: false,
              beds: [
                {
                  id: BED_A,
                  label: 'A',
                  archived: false,
                  occupant: {
                    allocationId: ASSIGNMENT,
                    studentId: CHILD,
                    name: 'Asha Rao',
                    since: '2026-07-01',
                  },
                },
                { id: BED_B, label: 'B', archived: false, occupant: null },
              ],
            },
          ],
        },
      }),
      [`GET /v1/hostel/hostels/${HOSTEL}/roll`]: () => ({
        json: {
          date: '2026-12-25',
          session: 'night',
          takenAt: null,
          residents: [
            { studentId: CHILD, name: 'Asha Rao', room: '101', bed: 'A', status: null, note: null },
          ],
        },
      }),
      [`PUT /v1/hostel/hostels/${HOSTEL}/roll`]: (b) => {
        roll = b;
        return { json: { rollCallId: TRIP, absent: 1, alerts: 1 } };
      },
      [`GET /v1/hostel/hostels/${HOSTEL}/visitors`]: () => ({
        json: { date: '2026-12-25', visitors: [] },
      }),
      [`POST /v1/hostel/hostels/${HOSTEL}/visitors`]: (b) => {
        visitor = b;
        return { status: 201, json: { visitorId: TRIP } };
      },
    });

    await page.goto(`${WEB}/hostel`);
    await expect(page.getByText('1 of 2 taken')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('link', { name: 'Tagore House' }).click();
    await expect(page.getByRole('heading', { name: 'Tagore House', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Move Asha Rao out' })).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Asha Rao · 101 A').selectOption('absent');
    await page.getByRole('button', { name: 'Save roll call' }).click();
    await expect
      .poll(() => roll)
      .toMatchObject({ session: 'night', entries: [{ studentId: CHILD, status: 'absent' }] });

    await page.getByLabel('Visitor’s name').fill('Meena Rao');
    await page.getByLabel('Purpose', { exact: true }).fill('Weekend visit');
    await page.getByLabel('Visiting').selectOption(CHILD);
    await page.getByRole('button', { name: 'Sign a visitor in' }).click();
    await expect
      .poll(() => visitor)
      .toEqual({
        name: 'Meena Rao',
        phone: null,
        purpose: 'Weekend visit',
        studentId: CHILD,
        idProof: null,
      });
  });
});

test.describe('library, inventory and devices', () => {
  test('a librarian issues a book and takes it back with a fine', async ({ page }) => {
    await openTenant(page);
    let issued: unknown = null;
    let open = true;
    const loan = (over: Record<string, unknown> = {}) => ({
      id: LOAN,
      copyId: ITEM,
      title: 'Wings of Fire',
      accessionNo: 'ACC-7',
      borrower: 'Asha Rao',
      studentId: CHILD,
      staffId: null,
      issuedAt: '2026-12-01T05:00:00.000Z',
      dueOn: '2026-12-15',
      overdue: true,
      returnedAt: null,
      outcome: null,
      fineMinor: 0,
      fineStatus: 'none',
      fineInvoiceId: null,
      ...over,
    });
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'library.manage': ['branch'],
          'library.view': ['branch'],
          'students.view': ['branch'],
          'org.structure.view': ['branch'],
        }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/library/loans': () => ({
        json: { today: '2026-12-25', loans: open ? [loan()] : [] },
      }),
      'GET /v1/library/settings': () => ({
        json: { loanDays: 14, maxLoans: 3, finePerDayMinor: 200, fineCapMinor: null },
      }),
      'GET /v1/library/titles': () => ({
        json: {
          titles: [
            {
              id: ITEM,
              branchId: BRANCH,
              title: 'Wings of Fire',
              authors: 'A. P. J. Abdul Kalam',
              isbn: null,
              publisher: null,
              year: null,
              subject: null,
              kind: 'book',
              replacementMinor: null,
              copies: 2,
              available: 1,
            },
          ],
        },
      }),
      'GET /v1/students': () => ({
        json: {
          students: [
            {
              id: CHILD,
              fullName: 'Asha Rao',
              admissionNo: 'A-101',
              group: 'Class 5 A',
              branchId: BRANCH,
            },
          ],
        },
      }),
      'POST /v1/library/loans': (b) => {
        issued = b;
        return { status: 201, json: { loan: loan({ dueOn: '2027-01-08', overdue: false }) } };
      },
      [`POST /v1/library/loans/${LOAN}/return`]: () => {
        open = false;
        return {
          json: {
            loan: loan({
              returnedAt: '2026-12-25T05:00:00.000Z',
              outcome: 'returned',
              fineMinor: 2000,
              fineStatus: 'invoiced',
            }),
            daysLate: 10,
          },
        };
      },
    });

    await page.goto(`${WEB}/books`);
    await expect(page.getByRole('heading', { name: 'Book library', level: 1 })).toBeVisible();
    await expect(page.getByText('1 of 2')).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Accession number', { exact: true }).fill('ACC-9');
    await page.getByRole('textbox', { name: 'Find the borrower' }).fill('Asha');
    await page.getByRole('button', { name: 'Find' }).click();
    await page.getByRole('button', { name: /^Asha Rao ·/ }).click();
    await page.getByRole('button', { name: 'Issue', exact: true }).click();
    await expect
      .poll(() => issued)
      .toEqual({ accessionNo: 'ACC-9', studentId: CHILD, staffId: null });
    await expect(page.getByText(/Wings of Fire issued, due/)).toBeVisible();

    await page.getByRole('button', { name: 'Return Wings of Fire' }).click();
    await expect(page.getByText('Done. Fine ₹20.00: added to fees.')).toBeVisible();
    await expectAccessible(page);
  });

  test('a purchase adds stock and goes to the accounts', async ({ page }) => {
    await openTenant(page);
    let purchase: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({ 'inventory.manage': ['branch'], 'org.structure.view': ['branch'] }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/inventory/items': () => ({
        json: {
          items: [
            {
              id: ITEM,
              branchId: BRANCH,
              name: 'Chalk box',
              sku: 'CH-1',
              kind: 'consumable',
              unit: 'box',
              reorderLevel: 10,
              onHand: 4,
              low: true,
              archived: false,
            },
          ],
        },
      }),
      'GET /v1/inventory/purchases': () => ({ json: { purchases: [] } }),
      'POST /v1/inventory/purchases': (b) => {
        purchase = b;
        return { status: 201, json: { purchaseId: LOAN, totalMinor: 120000, ledgerEntryId: LOAN } };
      },
    });

    await page.goto(`${WEB}/inventory`);
    await expect(page.getByText('4 box · reorder')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Supplier', { exact: true }).fill('Stationery Mart');
    await page.getByLabel('Paid from').selectOption('cash');
    await page.getByLabel('Quantity', { exact: true }).fill('50');
    await page.getByLabel('Cost per unit').fill('24');
    await page.getByRole('button', { name: 'Record purchase' }).click();
    await expect
      .poll(() => purchase)
      .toMatchObject({
        branchId: BRANCH,
        supplier: 'Stationery Mart',
        paidFrom: 'cash',
        lines: [{ itemId: ITEM, quantity: 50, unitCostMinor: 2400 }],
      });
    await expect(
      page.getByText('Purchase recorded: stock added and posted to the accounts.'),
    ).toBeVisible();
  });

  test('registering a terminal shows its key once', async ({ page }) => {
    await openTenant(page);
    let registered: unknown = null;
    const device = {
      id: DEVICE,
      branchId: BRANCH,
      name: 'Front gate',
      kind: 'attendance',
      vendor: null,
      vehicleId: null,
      keyPrefix: 'edd_ab12cd34',
      lastSeenAt: null,
      revokedAt: null,
      createdAt: '2026-12-25T05:00:00.000Z',
    };
    let devices: unknown[] = [];
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({ 'devices.manage': ['branch'], 'org.structure.view': ['branch'] }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/devices': () => ({ json: { devices } }),
      'GET /v1/devices/enrolments': () => ({ json: { enrolments: [] } }),
      'POST /v1/devices': (b) => {
        registered = b;
        devices = [{ ...device, unknownCodes7d: 0 }];
        return {
          status: 201,
          json: { device, key: 'edd_ab12cd34_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG' },
        };
      },
    });

    await page.goto(`${WEB}/devices`);
    await expect(page.getByText('No devices at this branch.')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Name', { exact: true }).fill('Front gate');
    await page.getByRole('button', { name: 'Register', exact: true }).click();
    await expect
      .poll(() => registered)
      .toEqual({
        branchId: BRANCH,
        name: 'Front gate',
        kind: 'attendance',
        vendor: null,
        vehicleId: null,
      });
    await expect(
      page.getByText('edd_ab12cd34_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'),
    ).toBeVisible();
    await expect(page.getByText('edd_ab12cd34…')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'I have saved the key' }).click();
    await expect(page.getByText('edd_ab12cd34_0123456789')).toHaveCount(0);
  });
});
