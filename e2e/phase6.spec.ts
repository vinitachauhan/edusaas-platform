import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 6 screens: the timetable with clash messages, today's registers, marking a
 * register (also offline, then syncing once), a locked register's change request,
 * approvals, settings, the parent's view and notifications.
 *
 * APIs are stood in for with page.route; the rules themselves (clashes, merge,
 * idempotent replays, the lock, alerts, isolation, the 1 s p95) are in
 * tests/integration/test/phase6.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000061';
const BRANCH = '00000000-0000-4000-8000-0000000006b1';
const GROUP = '00000000-0000-4000-8000-0000000006c1';
const SLOT = '00000000-0000-4000-8000-0000000006d1';
const SESSION = '00000000-0000-4000-8000-0000000006e1';
const S1 = '00000000-0000-4000-8000-0000000006f1';
const S2 = '00000000-0000-4000-8000-0000000006f2';
const CHANGE = '00000000-0000-4000-8000-0000000006a1';
const DATE = '2026-12-24';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
}

type Handler = (
  body: unknown,
  route: Route,
) => { status?: number; json?: unknown; abort?: boolean } | undefined;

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
    if (res.abort) return route.abort('internetdisconnected');
    return route.fulfill({
      status: res.status ?? 200,
      headers: cors,
      contentType: 'application/json',
      body: JSON.stringify(res.json ?? {}),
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
    planKey: 'growth',
    trialEndsAt: null,
    upgradeRequired: false,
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

const TEACHER = {
  'timetable.view': ['group'],
  'attendance.view': ['group'],
  'attendance.mark': ['group'],
  'recordings.upload': ['group'],
};
const ADMIN = {
  'timetable.view': ['tenant'],
  'timetable.manage': ['tenant'],
  'substitutions.manage': ['tenant'],
  'attendance.view': ['tenant'],
  'attendance.mark': ['tenant'],
  'attendance.edit_after_lock': ['tenant'],
  'tenant.settings.manage': ['tenant'],
  'org.structure.view': ['tenant'],
  'staff.view': ['tenant'],
};
const PARENT = { 'timetable.view': ['linked_children'], 'attendance.view': ['linked_children'] };

const slot = {
  id: SLOT,
  branchId: BRANCH,
  groupId: GROUP,
  groupName: 'Class 8 Section A',
  weekday: 4,
  periodId: '00000000-0000-4000-8000-000000000691',
  periodName: 'Period 1',
  startsAt: '08:00',
  endsAt: '08:45',
  subjectId: '00000000-0000-4000-8000-000000000692',
  subjectName: 'Mathematics',
  staffId: '00000000-0000-4000-8000-000000000693',
  staffName: 'Meera Iyer',
  roomId: null,
  roomName: null,
};

const register = (over: Record<string, unknown> = {}) => ({
  kind: 'daily',
  date: DATE,
  groupId: GROUP,
  groupName: 'Class 8 Section A',
  branchId: BRANCH,
  slot: null,
  session: null,
  version: 0,
  locksAt: '2026-12-24T12:30:00.000Z',
  locked: false,
  working: true,
  future: false,
  canMark: true,
  canEditAfterLock: false,
  students: [
    {
      id: S1,
      name: 'Aarav Rao',
      rollNo: '1',
      admissionNo: 'A1',
      inGroup: true,
      status: null,
      note: null,
      source: null,
    },
    {
      id: S2,
      name: 'Diya Shah',
      rollNo: '2',
      admissionNo: 'A2',
      inGroup: true,
      status: null,
      note: null,
      source: null,
    },
  ],
  ...over,
});

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const MARK_URL = `${WEB}/attendance/mark?kind=daily&groupId=${GROUP}&date=${DATE}`;

test.describe('timetable', () => {
  test('shows the week and explains a clash when a lesson cannot be placed', async ({ page }) => {
    await openTenant(page);
    let posted: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ADMIN) }),
      'GET /v1/structure': () => ({
        json: {
          orgType: 'school',
          terminology: {},
          overrides: {},
          branches: [],
          departments: [],
          subjects: [{ id: slot.subjectId, name: 'Mathematics', code: null, departmentId: null }],
          academicYears: [],
          groups: [
            {
              id: GROUP,
              branchId: BRANCH,
              parentId: null,
              departmentId: null,
              academicYearId: null,
              kind: 'section',
              name: 'A',
              code: null,
              capacity: null,
              roomId: null,
              sortOrder: 0,
              archived: false,
              displayName: 'Class 8 Section A',
            },
          ],
        },
      }),
      'GET /v1/timetable': () => ({ json: { academicYearId: 'y', staffId: null, slots: [slot] } }),
      'GET /v1/timetable/clashes': () => ({ json: { clashes: [] } }),
      'GET /v1/staff': () => ({
        json: [{ id: slot.staffId, fullName: 'Meera Iyer', branchId: BRANCH }],
      }),
      'GET /v1/rooms': () => ({ json: [] }),
      'GET /v1/bell-schedules': () => ({
        json: [
          {
            id: 'b',
            branchId: BRANCH,
            name: 'Weekdays',
            days: [1, 2, 3, 4, 5],
            periods: [
              {
                id: slot.periodId,
                name: 'Period 1',
                kind: 'period',
                startsAt: '08:00',
                endsAt: '08:45',
              },
            ],
          },
        ],
      }),
      'POST /v1/timetable/slots': (body) => {
        posted = body;
        return {
          status: 409,
          json: {
            error: {
              code: 'clash',
              message: 'This clashes with another lesson',
              details: { clashes: [{ reasons: ['teacher'], slot }] },
            },
          },
        };
      },
    });
    await page.goto(`${WEB}/timetable`);
    await expect(page.getByRole('heading', { name: 'Timetable', level: 1 })).toBeVisible();
    await expect(page.getByRole('cell', { name: /Mathematics/ })).toBeVisible();
    await expect(page.getByText('No clashes.')).toBeVisible();

    const form = page
      .locator('form')
      .filter({ has: page.getByRole('button', { name: 'Add lesson' }) });
    await form.getByLabel('Class or group').selectOption(GROUP);
    await form.getByLabel('Day').selectOption('4');
    await form.getByLabel('Period').selectOption(slot.periodId);
    await form.getByLabel('Subject').selectOption(slot.subjectId);
    await form.getByLabel('Teacher').selectOption(slot.staffId);
    await page.getByRole('button', { name: 'Add lesson' }).click();
    await expect(page.getByText('This clashes with another lesson')).toBeVisible();
    await expect(page.getByText(/the teacher is already teaching/)).toBeVisible();
    expect(posted).toMatchObject({ groupId: GROUP, weekday: 4, staffId: slot.staffId });
    await expectAccessible(page);
  });
});

test.describe('marking a register', () => {
  test('lists today’s registers and saves marks online', async ({ page }) => {
    await openTenant(page);
    const saves: Record<string, unknown>[] = [];
    let current = register();
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/attendance/today': () => ({
        json: {
          date: DATE,
          staffId: slot.staffId,
          daily: [
            {
              groupId: GROUP,
              groupName: 'Class 8 Section A',
              branchId: BRANCH,
              students: 2,
              working: true,
              session: null,
            },
          ],
          periods: [{ slot, covering: true, working: true, session: null }],
        },
      }),
      'GET /v1/attendance/register': () => ({ json: current }),
      'PUT /v1/attendance/sessions': (body) => {
        saves.push(body as Record<string, unknown>);
        current = register({
          version: 1,
          session: { id: SESSION, version: 1, recordingStatus: 'none' },
          students: register().students.map((s) => ({
            ...s,
            status: s.id === S1 ? 'absent' : 'present',
          })),
        });
        return {
          json: {
            status: 'saved',
            sessionId: SESSION,
            version: 1,
            applied: 2,
            unchanged: 0,
            conflicts: [],
            locked: false,
          },
        };
      },
    });
    await page.goto(`${WEB}/attendance`);
    await expect(page.getByRole('heading', { name: 'Attendance', level: 1 })).toBeVisible();
    await expect(page.getByText('covering')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('link', { name: 'Class 8 Section A' }).first().click();

    await expect(
      page.getByRole('heading', { name: 'Attendance: Class 8 Section A', level: 1 }),
    ).toBeVisible();
    await page
      .getByRole('group', { name: /Aarav Rao/ })
      .getByLabel('Absent')
      .check();
    await page.getByRole('button', { name: 'Mark everyone else present' }).click();
    await expect(
      page.getByRole('group', { name: /Diya Shah/ }).getByLabel('Present'),
    ).toBeChecked();
    await page
      .getByRole('group', { name: /Aarav Rao/ })
      .getByText('Add a note')
      .click();
    await page.getByLabel('Note for Aarav Rao (not sent to parents)').fill('Fever');
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Save 2 marks' }).click();
    await expect(page.getByText('2 marks saved.')).toBeVisible();
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({
      kind: 'daily',
      groupId: GROUP,
      baseVersion: 0,
      records: [
        { studentId: S1, status: 'absent', note: 'Fever' },
        { studentId: S2, status: 'present', note: null },
      ],
    });
    expect(saves[0]!.opId).toMatch(/^[0-9a-f-]{36}$/);
  });

  test('saves on the device while offline and sends it once when back online', async ({
    page,
    context,
  }) => {
    await openTenant(page);
    const saves: Record<string, unknown>[] = [];
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/attendance/register': () => ({ json: register() }),
      'PUT /v1/attendance/sessions': (body) => {
        saves.push(body as Record<string, unknown>);
        return {
          json: {
            status: 'saved',
            sessionId: SESSION,
            version: 1,
            applied: 1,
            unchanged: 0,
            conflicts: [{ studentId: S2, kept: 'present', yours: 'absent' }],
            locked: false,
          },
        };
      },
    });
    await page.goto(MARK_URL);
    await expect(page.getByRole('group', { name: /Aarav Rao/ })).toBeVisible();

    await context.setOffline(true);
    await expect(page.getByText(/You are offline/)).toBeVisible();
    await page
      .getByRole('group', { name: /Aarav Rao/ })
      .getByLabel('Absent')
      .check();
    await page
      .getByRole('group', { name: /Diya Shah/ })
      .getByLabel('Absent')
      .check();
    await page.getByRole('button', { name: 'Save 2 marks on this device' }).click();
    await expect(page.getByText(/Saved on this device \(2 marks\)/)).toBeVisible();
    await expect(page.getByText('1 save is waiting to be sent.')).toBeVisible();
    expect(saves).toHaveLength(0);
    await expectAccessible(page);

    await context.setOffline(false);
    await expect(page.getByText(/1 waiting save was sent\./)).toBeVisible();
    await expect(page.getByText(/1 mark had been changed by someone else/)).toBeVisible();
    await expect(page.getByText('1 save is waiting to be sent.')).toBeHidden();
    expect(saves).toHaveLength(1);
    expect(saves[0]).toMatchObject({ offline: true, baseVersion: 0 });
    // Reopening does not send it again.
    await page.reload();
    await expect(page.getByRole('group', { name: /Aarav Rao/ })).toBeVisible();
    await page.waitForTimeout(300);
    expect(saves).toHaveLength(1);
  });

  test('a locked register asks for a reason and sends the change for approval', async ({
    page,
  }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/attendance/register': () => ({
        json: register({
          locked: true,
          version: 3,
          session: { id: SESSION, version: 3, recordingStatus: 'none' },
          students: register().students.map((s) => ({ ...s, status: 'present' })),
        }),
      }),
      'PUT /v1/attendance/sessions': (body) => {
        sent = body as Record<string, unknown>;
        return {
          json: {
            status: 'change_requested',
            sessionId: SESSION,
            version: 3,
            applied: 0,
            unchanged: 0,
            conflicts: [],
            locked: true,
            changeId: CHANGE,
          },
        };
      },
    });
    await page.goto(MARK_URL);
    await expect(
      page.getByText(/This register is locked. Your changes will be sent for approval/),
    ).toBeVisible();
    await page
      .getByRole('group', { name: /Aarav Rao/ })
      .getByLabel('Absent')
      .check();
    await page.getByLabel('Reason for the change').fill('Marked the wrong child');
    await page.getByRole('button', { name: 'Send change for approval' }).click();
    await expect(page.getByText(/Sent for approval/)).toBeVisible();
    expect(sent).toMatchObject({ reason: 'Marked the wrong child', baseVersion: 3 });
    await expectAccessible(page);
  });

  test('a period register offers scanning and the class recording', async ({ page }) => {
    await openTenant(page);
    let scanned: unknown = null;
    let pending: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/attendance/register': () => ({
        json: register({
          kind: 'period',
          slot,
          session: { id: SESSION, version: 1, recordingStatus: 'none' },
          version: 1,
        }),
      }),
      'POST /v1/attendance/scan': (body) => {
        scanned = body;
        return { status: 201, json: { student: { id: S2, name: 'Diya Shah' }, status: 'present' } };
      },
      [`GET /v1/attendance/sessions/${SESSION}/recording`]: () => ({
        json: { recordingStatus: pending ? 'pending' : 'none', recording: null },
      }),
      [`PATCH /v1/attendance/sessions/${SESSION}`]: (body) => {
        pending = body;
        return { json: { id: SESSION, recordingStatus: 'pending' } };
      },
    });
    await page.goto(`${WEB}/attendance/mark?kind=period&slotId=${SLOT}&date=${DATE}`);
    await expect(
      page.getByRole('heading', { name: 'Attendance: Class 8 Section A, Mathematics (Period 1)' }),
    ).toBeVisible();
    await page.getByLabel('Card code or admission number').fill('A2');
    await page.getByRole('button', { name: 'Mark present' }).click();
    await expect(page.getByText('Diya Shah marked present.')).toBeVisible();
    expect(scanned).toMatchObject({ kind: 'period', slotId: SLOT, date: DATE, code: 'A2' });
    await page.getByRole('button', { name: 'Recording to follow' }).click();
    await expect(page.getByText('Marked as recording to follow.')).toBeVisible();
    expect(pending).toEqual({ recordingPending: true });
    await expectAccessible(page);
  });
});

test.describe('after the lock, settings and parents', () => {
  test('an approver sees the request with old and new marks and approves it', async ({ page }) => {
    await openTenant(page);
    let approved = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ADMIN) }),
      'GET /v1/attendance/changes': () => ({
        json: {
          changes: approved
            ? []
            : [
                {
                  id: CHANGE,
                  sessionId: SESSION,
                  kind: 'daily',
                  date: DATE,
                  groupId: GROUP,
                  groupName: 'Class 8 Section A',
                  subjectName: null,
                  periodName: null,
                  reason: 'Marked the wrong child',
                  status: 'pending',
                  mine: false,
                  canDecide: true,
                  decidedAt: null,
                  decisionNote: null,
                  createdAt: '2026-12-24T10:00:00Z',
                  items: [
                    {
                      studentId: S1,
                      studentName: 'Aarav Rao',
                      from: 'present',
                      to: 'absent',
                      note: null,
                    },
                  ],
                },
              ],
        },
      }),
      [`POST /v1/attendance/changes/${CHANGE}/approve`]: () => {
        approved = true;
        return { status: 201, json: { id: CHANGE, status: 'approved', version: 4 } };
      },
    });
    await page.goto(`${WEB}/attendance/changes`);
    await expect(page.getByRole('cell', { name: 'Aarav Rao' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Present' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Absent' })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: /Approve/ }).click();
    await expect(page.getByText('Change approved and applied.')).toBeVisible();
    await expect(page.getByText('Nothing here.')).toBeVisible();
  });

  test('settings choose the lock time and what parents are told', async ({ page }) => {
    await openTenant(page);
    let saved: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ADMIN) }),
      'GET /v1/attendance/settings': () => ({
        json: {
          dailyLockTime: '18:00',
          periodLockMinutes: 120,
          alertStatuses: ['absent'],
          alertPeriodAbsence: false,
          alertChannels: ['in_app', 'sms'],
        },
      }),
      'PATCH /v1/attendance/settings': (body) => {
        saved = body;
        return { json: body };
      },
    });
    await page.goto(`${WEB}/attendance/settings`);
    await page.getByLabel('Daily registers lock at').fill('16:30');
    await page.getByRole('checkbox', { name: 'Late' }).check();
    await page.getByRole('checkbox', { name: 'Email' }).check();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    expect(saved).toMatchObject({
      dailyLockTime: '16:30',
      alertStatuses: ['absent', 'late'],
      alertChannels: ['in_app', 'sms', 'email'],
    });
  });

  test('a parent sees their child’s attendance and the absence alert', async ({ page }) => {
    await openTenant(page);
    const summary = {
      total: 20,
      present: 18,
      absent: 1,
      late: 1,
      half_day: 0,
      excused: 0,
      percent: 95,
    };
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/attendance/mine': () => ({
        json: {
          children: [
            {
              student: { id: S1, name: 'Aarav Rao', groupName: 'Class 8 Section A' },
              from: '2026-11-25',
              to: DATE,
              summary,
              days: [{ date: '2026-12-22', status: 'absent' }],
              bySubject: [],
            },
          ],
        },
      }),
      'GET /v1/notifications/mine': () => ({
        json: {
          unread: 1,
          notifications: [
            {
              id: CHANGE,
              kind: 'attendance_alert',
              params: {
                student: 'Aarav',
                status: 'absent',
                date: '2026-12-22',
                organisation: 'Sunrise School',
              },
              studentId: S1,
              at: '2026-12-22T04:00:00Z',
              read: false,
            },
          ],
        },
      }),
    });
    await page.goto(`${WEB}/attendance/mine`);
    await expect(page.getByText('95% attendance')).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Absent' })).toBeVisible();
    await expectAccessible(page);
    await page.goto(`${WEB}/notifications`);
    await expect(page.getByText(/Aarav was marked Absent on/)).toBeVisible();
    await expect(page.getByText('1 unread notification.')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('installed app', () => {
  test.use({ serviceWorkers: 'allow' });

  test('a register opened once still opens with no connection', async ({ page, context }) => {
    await openTenant(page);
    let offline = false;
    await api(page, {
      'GET /v1/tenant': () => (offline ? { abort: true } : { json: tenantView(TEACHER) }),
      'GET /v1/attendance/register': () => (offline ? { abort: true } : { json: register() }),
    });
    await page.goto(MARK_URL);
    await expect(page.getByRole('group', { name: /Aarav Rao/ })).toBeVisible();
    // The service worker takes over and keeps this page and its scripts.
    await page.waitForFunction(() => !!navigator.serviceWorker.controller, undefined, {
      timeout: 15_000,
    });
    await expect
      .poll(() => page.evaluate(async () => !!(await caches.match('/attendance/mark'))), {
        timeout: 15_000,
      })
      .toBe(true);

    offline = true;
    await context.setOffline(true);
    await page.reload();
    await expect(page.getByText(/Showing the copy kept on this device/)).toBeVisible();
    await expect(page.getByRole('group', { name: /Diya Shah/ })).toBeVisible();
  });
});
