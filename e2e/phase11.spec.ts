import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 11 screens: a staff member's own HR page (check-in with the device location,
 * the month, leave, payslips, appraisals), leave approvals with the cover prompt, the
 * staff register, HR settings, a staff record's pay set-up, and a payroll run.
 *
 * APIs are stood in for with page.route; the rules (geofence, balances, the 500-staff
 * run, provider figures, maker-checker, ledger) are in tests/integration/test/phase11.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const STAFF = '00000000-0000-4000-8000-0000000011a1';
const OTHER = '00000000-0000-4000-8000-0000000011a2';
const CL = '00000000-0000-4000-8000-0000000011b1';
const LWP = '00000000-0000-4000-8000-0000000011b2';
const REQUEST = '00000000-0000-4000-8000-0000000011c1';
const SLIP = '00000000-0000-4000-8000-0000000011d1';
const RUN = '00000000-0000-4000-8000-0000000011e1';
const APPRAISAL = '00000000-0000-4000-8000-0000000011f1';
const BRANCH = '00000000-0000-4000-8000-0000000011f2';
const SHIFT = '00000000-0000-4000-8000-0000000011f3';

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
  const cors = {
    'access-control-allow-origin': WEB,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type, x-eds-csrf, x-tenant-id, x-file-name',
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  };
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

const SELF = {
  'hr.staff_attendance.view': ['self'],
  'hr.staff_attendance.mark': ['self'],
  'hr.leave.request': ['self'],
  'payroll.view': ['self'],
};
const PRINCIPAL = {
  ...SELF,
  'hr.staff_attendance.view': ['branch'],
  'hr.leave.approve': ['branch'],
  'substitutions.manage': ['branch'],
};
const HR_ADMIN = {
  ...PRINCIPAL,
  'hr.staff_attendance.mark': ['tenant'],
  'hr.manage': ['tenant'],
  'payroll.view': ['tenant'],
  'payroll.manage': ['tenant'],
  'payroll.run': ['tenant'],
};

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const day = (date: string, status: string, over: Record<string, unknown> = {}) => ({
  date,
  status,
  source: 'app',
  checkInAt: null,
  checkOutAt: null,
  lateMinutes: 0,
  workedMinutes: null,
  outsideGeofence: false,
  distanceM: null,
  note: null,
  ...over,
});

const myHr = (record: unknown = null) => ({
  staff: { id: STAFF, name: 'Meera Iyer', designation: 'Teacher' },
  today: { date: '2026-12-24', record, canCheckIn: !record, canCheckOut: !!record },
  shift: { name: 'Day', startsAt: '09:00', endsAt: '17:00', graceMinutes: 10 },
  geofence: { mode: 'require', radiusM: 150 },
  month: {
    period: '2026-12',
    days: [
      day('2026-12-22', 'present', {
        checkInAt: '2026-12-22T03:25:00Z',
        checkOutAt: '2026-12-22T11:40:00Z',
        workedMinutes: 495,
      }),
      day('2026-12-23', 'late', { checkInAt: '2026-12-23T03:55:00Z', lateMinutes: 25 }),
    ],
    summary: { present: 1, late: 1, halfDay: 0, absent: 0, onLeave: 0, lateMinutes: 25 },
  },
  balances: [
    {
      typeId: CL,
      code: 'CL',
      name: 'Casual leave',
      paid: true,
      allowHalfDay: true,
      granted: 12,
      carried: 2,
      adjusted: 0,
      used: 3,
      pending: 0,
      available: 11,
    },
    {
      typeId: LWP,
      code: 'LWP',
      name: 'Leave without pay',
      paid: false,
      allowHalfDay: true,
      granted: null,
      carried: null,
      adjusted: null,
      used: null,
      pending: 0,
      available: null,
    },
  ],
  leaveYearStart: '2026-04-01',
  requests: [
    {
      id: REQUEST,
      type: 'Casual leave',
      startsOn: '2026-12-29',
      endsOn: '2026-12-30',
      halfDay: false,
      days: 2,
      status: 'pending',
      reason: 'Family',
      decisionNote: null,
    },
  ],
  appraisals: [
    {
      id: APPRAISAL,
      period: '2026',
      reviewer: 'Priya Nair',
      rating: 4,
      strengths: 'Clear teaching',
      improvements: 'Feedback speed',
      goals: 'Lead a club',
      status: 'shared',
      sharedAt: '2026-12-01T00:00:00Z',
      acknowledgedAt: null,
      staffComment: null,
    },
  ],
});

const payslip = {
  id: SLIP,
  runId: RUN,
  period: '2026-11',
  status: 'final',
  currency: 'INR',
  staff: { id: STAFF, name: 'Meera Iyer', employeeNo: 'T-014', designation: 'Teacher' },
  days: { inPeriod: 30, employed: 30, payable: 27.5, lop: 2.5 },
  lines: [
    { code: 'BASIC', name: 'Basic', kind: 'earning', amountMinor: 2750000 },
    { code: 'HRA', name: 'House rent allowance', kind: 'earning', amountMinor: 1375000 },
    { code: 'PF_EE', name: 'Provident fund (employee)', kind: 'statutory', amountMinor: 180000 },
    { code: 'PT', name: 'Professional tax', kind: 'statutory', amountMinor: 20000 },
    { code: 'CANTEEN', name: 'Canteen', kind: 'deduction', amountMinor: 50000 },
    { code: 'PF_ER_EPF', name: 'Provident fund (employer)', kind: 'employer', amountMinor: 55050 },
  ],
  grossMinor: 4125000,
  statutoryMinor: 200000,
  otherDeductionsMinor: 50000,
  netMinor: 3875000,
  employerMinor: 180000,
  provider: 'simulated',
  payout: { status: 'paid', paidAt: '2026-12-01T00:00:00Z' },
};

test.describe('HR self-service', () => {
  test('a staff member checks in with their location, asks for leave and reads a payslip', async ({
    page,
  }) => {
    await page.context().grantPermissions(['geolocation'], { origin: WEB });
    await page.context().setGeolocation({ latitude: 19.0763, longitude: 72.8777, accuracy: 12 });
    await openTenant(page);
    let checkIn: unknown = null;
    let leave: unknown = null;
    let acknowledged: unknown = null;
    let state: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(SELF) }),
      'GET /v1/hr/me': () => ({ json: myHr(state) }),
      'POST /v1/hr/check-in': (b) => {
        checkIn = b;
        state = day('2026-12-24', 'present', {
          checkInAt: new Date().toISOString(),
          distanceM: 33,
        });
        return { json: state };
      },
      'POST /v1/hr/leave/requests': (b) => {
        leave = b;
        return { status: 201, json: { id: REQUEST, days: 1 } };
      },
      [`POST /v1/hr/appraisals/${APPRAISAL}/acknowledge`]: (b) => {
        acknowledged = b;
        return { json: {} };
      },
      'GET /v1/payroll/me': () => ({
        json: {
          payslips: [
            {
              id: SLIP,
              period: '2026-11',
              status: 'final',
              currency: 'INR',
              grossMinor: 4125000,
              netMinor: 3875000,
            },
          ],
        },
      }),
      [`GET /v1/payroll/payslips/${SLIP}`]: () => ({ json: payslip }),
    });
    await page.goto(`${WEB}/hr`);
    await expect(page.getByRole('heading', { name: 'My HR', level: 1 })).toBeVisible();
    await expect(page.getByText('Check-in works only at the branch (within 150 m).')).toBeVisible();
    await expect(
      page.getByText('Present 1, late 1, half days 0, absent 0, on leave 0.'),
    ).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Check in' }).click();
    await expect(page.getByRole('button', { name: 'Check out' })).toBeVisible();
    expect(checkIn).toEqual({ location: { latitude: 19.0763, longitude: 72.8777, accuracyM: 12 } });

    await page.getByLabel('Type').selectOption(CL);
    await page.getByLabel('From').fill('2027-01-04');
    await page.getByLabel('Half day').check();
    await expect(page.getByLabel('To', { exact: true })).toHaveCount(0);
    await page.getByLabel('Reason (optional)').fill('Appointment');
    await page.getByRole('button', { name: 'Send request' }).click();
    await expect
      .poll(() => leave)
      .toEqual({
        leaveTypeId: CL,
        startsOn: '2027-01-04',
        endsOn: '2027-01-04',
        halfDay: true,
        reason: 'Appointment',
      });

    await page.getByLabel('Your comment (optional)').fill('Thank you');
    await page.getByRole('button', { name: 'Acknowledge' }).click();
    await expect.poll(() => acknowledged).toEqual({ comment: 'Thank you' });

    await page.getByRole('button', { name: 'View 2026-11' }).click();
    await expect(page.getByRole('heading', { name: 'Payslip for 2026-11' })).toBeVisible();
    await expect(page.getByText('Payable days 27.5 of 30 · Loss of pay (days): 2.5')).toBeVisible();
    await expect(page.getByText('Net pay: ₹38,750.00')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('HR management', () => {
  test('an approver approves leave and is pointed to cover', async ({ page }) => {
    await openTenant(page);
    let decided: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/hr/leave/requests': () => ({
        json: {
          requests: decided
            ? []
            : [
                {
                  id: REQUEST,
                  staffId: STAFF,
                  name: 'Meera Iyer',
                  type: 'Casual leave',
                  paid: true,
                  startsOn: '2026-12-29',
                  endsOn: '2026-12-30',
                  halfDay: false,
                  days: 2,
                  reason: 'Family',
                  status: 'pending',
                  decisionNote: null,
                  requestedAt: '2026-12-20T00:00:00Z',
                  canDecide: true,
                },
              ],
        },
      }),
      [`POST /v1/hr/leave/requests/${REQUEST}/approve`]: (b) => {
        decided = b;
        return { json: { id: REQUEST, status: 'approved', lessonsAffected: 4 } };
      },
    });
    await page.goto(`${WEB}/hr/leave`);
    await expect(page.getByRole('heading', { name: 'Meera Iyer' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reject' })).toBeDisabled();
    await expectAccessible(page);
    await page.getByLabel('Note (needed to reject)').fill('Enjoy');
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('link', { name: 'Arrange cover' })).toHaveAttribute(
      'href',
      '/timetable/substitutions',
    );
    expect(decided).toEqual({ note: 'Enjoy' });
    await expect(page.getByText('No requests.')).toBeVisible();
  });

  test('the register marks staff by hand, and settings set shifts and the check-in fence', async ({
    page,
  }) => {
    await openTenant(page);
    let marked: unknown = null;
    let fence: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(HR_ADMIN) }),
      'GET /v1/hr/attendance': () => ({
        json: {
          date: '2026-12-24',
          staff: [
            {
              staffId: STAFF,
              name: 'Meera Iyer',
              employeeNo: 'T-014',
              designation: 'Teacher',
              record: day('2026-12-24', 'late', {
                checkInAt: '2026-12-24T03:55:00Z',
                lateMinutes: 25,
                outsideGeofence: true,
              }),
              canMark: true,
            },
            {
              staffId: OTHER,
              name: 'Sunil Das',
              employeeNo: 'T-020',
              designation: 'Teacher',
              record: day('2026-12-24', 'on_leave', { source: 'leave' }),
              canMark: false,
            },
          ],
          summary: { present: 0, late: 1, halfDay: 0, absent: 0, onLeave: 1, lateMinutes: 25 },
        },
      }),
      'PUT /v1/hr/attendance': (b) => {
        marked = b;
        return { json: { saved: 1, skipped: [] } };
      },
      'GET /v1/hr/settings': () => ({
        json: {
          settings: { leaveYearStartMonth: 4, latesPerHalfDay: 3, absentIsLop: true },
          tenantWide: true,
          branches: [{ id: BRANCH, name: 'Main campus', geofence: null }],
          shifts: [
            {
              id: SHIFT,
              branchId: BRANCH,
              name: 'Day',
              startsAt: '09:00',
              endsAt: '17:00',
              graceMinutes: 10,
              fullDayMinutes: 480,
            },
          ],
          leaveTypes: [
            {
              id: CL,
              code: 'CL',
              name: 'Casual leave',
              paid: true,
              annualDays: 12,
              carryForwardMax: 5,
              allowHalfDay: true,
              active: true,
            },
          ],
        },
      }),
      'GET /v1/hr/contracts/expiring': () => ({
        json: {
          today: '2026-12-24',
          contracts: [
            {
              documentId: SLIP,
              title: 'Contract 2026',
              expiresOn: '2027-01-15',
              expired: false,
              staffId: OTHER,
              name: 'Sunil Das',
            },
          ],
        },
      }),
      [`PUT /v1/hr/branches/${BRANCH}/geofence`]: (b) => {
        fence = b;
        return { json: b };
      },
    });
    await page.goto(`${WEB}/hr/attendance`);
    await expect(page.getByText('Late · App · Outside the branch')).toBeVisible();
    await expect(page.getByLabel('Mark: Sunil Das')).toHaveCount(0);
    await expectAccessible(page);
    await page.getByLabel('Mark: Meera Iyer').selectOption('present');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect
      .poll(() => marked)
      .toEqual({ date: '2026-12-24', entries: [{ staffId: STAFF, status: 'present' }] });

    await page.goto(`${WEB}/hr/settings`);
    await expect(page.getByRole('heading', { name: 'Shifts' })).toBeVisible();
    await expect(page.getByText(/Contract 2026 · Ends .*2027/)).toBeVisible();
    await expectAccessible(page);
    const main = page.getByRole('group', { name: 'Main campus' });
    await main.getByLabel('Mode').selectOption('require');
    await main.getByLabel('Latitude').fill('19.076');
    await main.getByLabel('Longitude').fill('72.8777');
    await main.getByLabel('Radius (metres)').fill('120');
    await main.getByRole('button', { name: 'Save' }).click();
    await expect
      .poll(() => fence)
      .toEqual({ latitude: 19.076, longitude: 72.8777, radiusM: 120, mode: 'require' });
  });
});

test.describe('payroll', () => {
  const run = (status: string) => ({
    id: RUN,
    period: '2026-11',
    branchId: null,
    branchName: null,
    currency: 'INR',
    status,
    provider: 'simulated',
    staffCount: 501,
    grossMinor: 2_150_000_000,
    statutoryMinor: 180_000_000,
    otherDeductionsMinor: 50000,
    netMinor: 1_969_950_000,
    employerMinor: 210_000_000,
    exceptionCount: 1,
    payMode: null,
    computedAt: '2026-12-02T00:00:00Z',
    approvedAt: null,
    paidAt: null,
  });

  test('a run is created, approved by a second person and shows its exceptions', async ({
    page,
  }) => {
    await openTenant(page);
    let created: unknown = null;
    let status = 'computed';
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(HR_ADMIN) }),
      'GET /v1/payroll/runs': () => ({
        json: {
          provider: 'simulated',
          tenantWide: true,
          branches: [{ id: BRANCH, name: 'Main campus' }],
          runs: [run('paid')],
        },
      }),
      'GET /v1/payroll/staff': () => ({
        json: {
          currency: 'INR',
          staff: [
            {
              staffId: STAFF,
              name: 'Meera Iyer',
              employeeNo: 'T-014',
              designation: 'Teacher',
              profile: { payMode: 'bypass', accountLast4: '6789' },
              structure: { effectiveFrom: '2026-11-01', monthlyGrossMinor: 4660000 },
            },
            {
              staffId: OTHER,
              name: 'Sunil Das',
              employeeNo: 'T-020',
              designation: 'Teacher',
              profile: null,
              structure: null,
            },
          ],
        },
      }),
      'POST /v1/payroll/runs': (b) => {
        created = b;
        return { status: 201, json: { id: RUN } };
      },
      [`GET /v1/payroll/runs/${RUN}`]: () => ({
        json: {
          run: run(status),
          exceptions: [{ staffId: OTHER, name: 'Sunil Das', reason: 'no_structure' }],
          error: null,
          job: null,
          payslips: [
            {
              id: SLIP,
              staffId: STAFF,
              name: 'Meera Iyer',
              employeeNo: 'T-014',
              status: status === 'computed' ? 'draft' : 'final',
              daysInPeriod: 30,
              payableDays: 27.5,
              lopDays: 2.5,
              grossMinor: 4125000,
              statutoryMinor: 200000,
              otherDeductionsMinor: 50000,
              netMinor: 3875000,
              employerMinor: 180000,
              payout: null,
            },
          ],
          can: {
            compute: status === 'computed',
            approve: status === 'computed',
            pay: status === 'approved',
            cancel: status === 'computed',
          },
        },
      }),
      [`POST /v1/payroll/runs/${RUN}/approve`]: () => {
        status = 'approved';
        return { json: { id: RUN, status: 'approved', payslips: 501 } };
      },
    });
    await page.goto(`${WEB}/payroll`);
    await expect(
      page.getByText(
        'The simulated provider uses reference rules for development. It is not for filing.',
      ),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: '2026-11' })).toBeVisible();
    await expect(page.getByText('No pay profile.')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Month').fill('2026-11');
    await page.getByRole('button', { name: 'Create run' }).click();
    await expect(page).toHaveURL(new RegExp(`/payroll/run\\?id=${RUN}`));
    expect(created).toEqual({ month: '2026-11', branchId: null });

    await expect(page.getByRole('heading', { name: 'Payroll run 2026-11' })).toBeVisible();
    await expect(page.getByText('Sunil Das: No salary structure')).toBeVisible();
    await expect(
      page.getByText('Statutory figures come from the payroll provider (simulated).'),
    ).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Approve' }).click();
    await expect(page.getByRole('button', { name: 'Pay' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  });

  test('a staff record takes a pay profile and a structure version', async ({ page }) => {
    await openTenant(page);
    let profile: unknown = null;
    let structure: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(HR_ADMIN) }),
      [`GET /v1/hr/staff/${STAFF}`]: () => ({
        json: {
          staff: {
            id: STAFF,
            name: 'Meera Iyer',
            employeeNo: 'T-014',
            designation: 'Teacher',
            branchId: BRANCH,
            joinedOn: '2024-06-01',
            status: 'active',
          },
          shift: { id: SHIFT, name: 'Day' },
          shifts: [{ id: SHIFT, name: 'Day', startsAt: '09:00', endsAt: '17:00' }],
          balances: myHr().balances,
          appraisals: [],
          can: { manage: true, adjust: true, appraise: true },
        },
      }),
      [`GET /v1/payroll/staff/${STAFF}`]: () => ({
        json: {
          staff: { id: STAFF, name: 'Meera Iyer' },
          country: 'IN',
          currency: 'INR',
          profile: null,
          structures: [],
          payslips: [],
          can: { manage: true },
        },
      }),
      [`PUT /v1/payroll/staff/${STAFF}/profile`]: (b) => {
        profile = b;
        return { json: {} };
      },
      [`POST /v1/payroll/staff/${STAFF}/structures`]: (b) => {
        structure = b;
        return { status: 201, json: { id: SLIP } };
      },
    });
    await page.goto(`${WEB}/hr/staff?id=${STAFF}`);
    await expect(page.getByRole('heading', { name: 'Meera Iyer', level: 1 })).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Bank account (leave blank to keep)').fill('HDFC0001234:50100123456789');
    await page.getByLabel('Professional tax state').selectOption('MH');
    await page.getByRole('button', { name: 'Save profile' }).click();
    await expect
      .poll(() => profile)
      .toEqual({
        payeeName: 'Meera Iyer',
        payMode: 'bypass',
        statutory: { ptState: 'MH' },
        account: 'HDFC0001234:50100123456789',
      });

    await page.getByLabel('Effective from').fill('2027-01-01');
    await page
      .getByLabel(/^Lines:/)
      .fill('BASIC, Basic, earning, 30000, yes, yes\nCANTEEN, Canteen, deduction, 500');
    await page.getByRole('button', { name: 'Add version' }).click();
    await expect
      .poll(() => structure)
      .toEqual({
        effectiveFrom: '2027-01-01',
        lines: [
          {
            code: 'BASIC',
            name: 'Basic',
            kind: 'earning',
            amountMinor: 3000000,
            prorate: true,
            taxable: true,
          },
          {
            code: 'CANTEEN',
            name: 'Canteen',
            kind: 'deduction',
            amountMinor: 50000,
            prorate: true,
            taxable: false,
          },
        ],
      });
  });
});
