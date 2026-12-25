import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 9 screens: notices with a reach and cost preview, the class feed, teacher–parent
 * chat and moderation, messaging settings and credit packs, the calendar and PTM
 * booking, homework, the library, facility tasks, the visitor log, reports and
 * schedules, the role dashboard, notifications and device settings.
 *
 * APIs are stood in for with page.route; the rules themselves (credits stopping at
 * zero, office hours, late work, photo-on-done, report access) are in
 * tests/integration/test/phase9.test.ts. Every screen is checked with axe.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000091';
const BRANCH = '00000000-0000-4000-8000-0000000009a1';
const GROUP = '00000000-0000-4000-8000-0000000009a2';
const SUBJECT = '00000000-0000-4000-8000-0000000009a3';
const STUDENT = '00000000-0000-4000-8000-0000000009b1';
const NOTICE = '00000000-0000-4000-8000-0000000009c1';
const CONV = '00000000-0000-4000-8000-0000000009c2';
const MSG = '00000000-0000-4000-8000-0000000009c3';
const EVENT = '00000000-0000-4000-8000-0000000009c4';
const SLOT1 = '00000000-0000-4000-8000-0000000009c5';
const SLOT2 = '00000000-0000-4000-8000-0000000009c6';
const TEACHER_M = '00000000-0000-4000-8000-0000000009c7';
const HW = '00000000-0000-4000-8000-0000000009c8';
const SUB = '00000000-0000-4000-8000-0000000009c9';
const TASK = '00000000-0000-4000-8000-0000000009d1';
const WORKER_M = '00000000-0000-4000-8000-0000000009d2';
const VISITOR = '00000000-0000-4000-8000-0000000009d3';
const QUOTE = '00000000-0000-4000-8000-0000000009d4';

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
  departments: [],
  subjects: [{ id: SUBJECT, name: 'Mathematics', code: null, departmentId: null }],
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
};

const PRINCIPAL = {
  'notices.view': ['tenant'],
  'notices.post': ['tenant'],
  'events.manage': ['tenant'],
  'messages.moderate': ['tenant'],
  'messaging.credits.manage': ['tenant'],
  'tenant.billing.manage': ['tenant'],
  'reports.view': ['tenant'],
  'reports.schedule': ['tenant'],
  'service_tasks.view': ['tenant'],
  'service_tasks.manage': ['tenant'],
  'visitors.manage': ['tenant'],
  'org.structure.view': ['tenant'],
  'staff.view': ['tenant'],
};
const TEACHER = {
  'notices.view': ['group'],
  'notices.post': ['group'],
  'messages.send': ['group'],
  'lms.view': ['group'],
  'assignments.manage': ['subject_group'],
  'materials.manage': ['subject_group'],
};
const PARENT = {
  'notices.view': ['linked_children'],
  'messages.send': ['linked_children'],
  'lms.view': ['linked_children'],
};
const STUDENT_ROLE = {
  'notices.view': ['self'],
  'lms.view': ['self'],
  'assignments.submit': ['self'],
};
const WORKER = { 'service_tasks.view': ['self'], 'service_tasks.work': ['self'] };

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const soon = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();

test.describe('notices and the class feed', () => {
  test('the Principal previews reach and SMS cost, then sends', async ({ page }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/notices': () => ({
        json: {
          unread: 1,
          notices: [
            {
              id: NOTICE,
              kind: 'notice',
              branchId: null,
              groupId: null,
              place: 'The whole organisation',
              audience: ['parents'],
              title: 'Annual day on Friday',
              body: 'Doors open at 9.',
              pinned: true,
              channels: ['in_app'],
              status: 'published',
              author: 'Principal',
              publishedAt: soon(-2),
              read: false,
              file: null,
              canManage: true,
              canHide: false,
            },
          ],
        },
      }),
      'POST /v1/notices/preview': () => ({
        json: {
          place: 'Class 8 Section A',
          staff: 3,
          students: 40,
          parents: 62,
          withPhone: 60,
          smsCreditsPerMessage: 1,
          smsCredits: 60,
          whatsappCredits: 0,
          balances: { sms: 500, whatsapp: 0 },
          paidChannelsAllowed: true,
        },
      }),
      'POST /v1/notices': (b) => {
        sent = b as Record<string, unknown>;
        return { status: 201, json: { id: NOTICE } };
      },
    });
    await page.goto(`${WEB}/notices`);
    await expect(page.getByRole('link', { name: 'Annual day on Friday' })).toBeVisible();
    await expect(page.getByText('1 unread notice.')).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Who it is for').selectOption({ label: 'Class 8 Section A' });
    await page.getByLabel('Parents').check();
    await page.getByLabel('Title').fill('PTM next week');
    await page.getByLabel('Message').fill('Please book a slot.');
    await page.getByLabel('SMS').check();
    await page.getByRole('button', { name: 'Check who it reaches' }).click();
    await expect(page.getByText('3 staff, 40 students and 62 parents.')).toBeVisible();
    await expect(
      page.getByText(/60 phone numbers, 1 credit\(s\) each, 60 credits in all/),
    ).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Send notice' }).click();
    await expect(page.getByText('Notice sent.')).toBeVisible();
    expect(sent).toMatchObject({
      groupId: GROUP,
      branchId: null,
      audience: ['parents'],
      channels: ['in_app', 'push', 'sms'],
    });
  });

  test('a teacher turns the class feed on and posts', async ({ page }) => {
    await openTenant(page);
    let enabled = false;
    let posted: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/structure': () => ({ json: structure }),
      [`GET /v1/class-feeds/${GROUP}`]: () => ({
        json: {
          groupId: GROUP,
          name: 'Class 8 Section A',
          enabled,
          canToggle: true,
          canPost: enabled,
        },
      }),
      [`PUT /v1/class-feeds/${GROUP}`]: (b) => {
        enabled = (b as { enabled: boolean }).enabled;
        return { json: { enabled } };
      },
      'GET /v1/notices': () => ({ json: { unread: 0, notices: [] } }),
      'POST /v1/notices': (b) => {
        posted = b as Record<string, unknown>;
        return { status: 201, json: { id: NOTICE } };
      },
    });
    await page.goto(`${WEB}/notices/feed?group=${GROUP}`);
    await expect(
      page.getByRole('heading', { name: 'Class feed: Class 8 Section A' }),
    ).toBeVisible();
    await expect(page.getByText('The feed is turned off for this class.')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Turn the feed on' }).click();
    await expect(page.getByText('Class feed turned on.')).toBeVisible();
    await page.getByLabel('Post', { exact: true }).fill('Bring your geometry box tomorrow.');
    await page.getByRole('button', { name: 'Post', exact: true }).click();
    await expect(page.getByText('Posted.')).toBeVisible();
    expect(posted).toMatchObject({ kind: 'post', groupId: GROUP });
    await expectAccessible(page);
  });
});

test.describe('chat', () => {
  const thread = (over: Record<string, unknown> = {}) => ({
    id: CONV,
    side: 'guardian',
    status: 'open',
    closedReason: null,
    student: 'Aarav Shah',
    staff: 'Meera Iyer',
    guardian: 'Rohan Shah',
    officeHours: {
      open: false,
      nextOpening: soon(14),
      mode: 'hold',
      timezone: 'Asia/Kolkata',
      windows: [],
    },
    otherReadAt: null,
    messages: [
      {
        id: MSG,
        from: 'staff',
        mine: false,
        body: 'Aarav did well in the test.',
        hidden: false,
        hiddenReason: null,
        afterHours: false,
        reported: false,
        at: soon(-20),
      },
    ],
    ...over,
  });

  test('a parent messages the class teacher after hours and reports a message', async ({
    page,
  }) => {
    await openTenant(page);
    let sent: unknown = null;
    let reported: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/conversations': () => ({
        json: {
          unread: 1,
          conversations: [
            {
              id: CONV,
              side: 'guardian',
              with: 'Meera Iyer',
              student: 'Aarav Shah',
              studentId: STUDENT,
              status: 'open',
              lastMessageAt: soon(-20),
              unread: 1,
            },
          ],
        },
      }),
      'GET /v1/dashboard': () => ({
        json: { children: [{ studentId: STUDENT, name: 'Aarav Shah', self: false }] },
      }),
      'GET /v1/contacts': () => ({
        json: {
          side: 'guardian',
          student: { id: STUDENT, name: 'Aarav Shah' },
          teachers: [{ membershipId: TEACHER_M, name: 'Meera Iyer', roles: ['Class Teacher'] }],
          guardians: [],
        },
      }),
      [`GET /v1/conversations/${CONV}`]: () => ({ json: thread() }),
      [`POST /v1/conversations/${CONV}/read`]: () => ({ json: {} }),
      [`POST /v1/conversations/${CONV}/messages`]: (b) => {
        sent = b;
        return {
          status: 201,
          json: { id: MSG, at: soon(0), afterHours: true, notifyAt: soon(14) },
        };
      },
      [`POST /v1/chat/${MSG}/report`]: (b) => {
        reported = b;
        return { json: { reported: true } };
      },
    });
    await page.goto(`${WEB}/messages`);
    await expect(page.getByRole('link', { name: 'Meera Iyer' })).toBeVisible();
    await page.getByLabel('Student').selectOption(STUDENT);
    await expect(page.getByLabel('Teacher')).toBeVisible();
    await expectAccessible(page);

    await page.goto(`${WEB}/messages/thread?id=${CONV}`);
    await expect(page.getByRole('heading', { name: 'Conversation with Meera Iyer' })).toBeVisible();
    await expect(page.getByText(/The teacher is outside office hours/)).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Message', { exact: true }).fill('Thank you!');
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.poll(() => sent).toEqual({ body: 'Thank you!' });

    await page.getByRole('button', { name: 'Report' }).click();
    await page.getByLabel('Why are you reporting this message?').fill('Not appropriate');
    await page.getByRole('button', { name: 'Send report' }).click();
    await expect(page.getByText('Reported. A moderator will look at it.')).toBeVisible();
    expect(reported).toEqual({ reason: 'Not appropriate' });
  });

  test('a moderator hides a reported message', async ({ page }) => {
    await openTenant(page);
    let hidden: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/moderation': () => ({
        json: {
          conversations: [
            {
              id: CONV,
              staff: 'Meera Iyer',
              guardian: 'Rohan Shah',
              student: 'Aarav Shah',
              group: 'Class 8 Section A',
              status: 'open',
              reports: [
                {
                  messageId: MSG,
                  from: 'guardian',
                  body: 'Rude words',
                  reason: 'Abusive',
                  at: soon(-1),
                  hidden: !!hidden,
                },
              ],
            },
          ],
        },
      }),
      [`POST /v1/chat/${MSG}/hide`]: (b) => {
        hidden = b;
        return { json: { hidden: true } };
      },
    });
    await page.goto(`${WEB}/messages/moderation`);
    await expect(page.getByText('Rude words')).toBeVisible();
    await expectAccessible(page);
    const hide = page.getByRole('button', { name: 'Hide message' });
    await expect(hide).toBeDisabled();
    await page.getByLabel('Reason for hiding').fill('Abusive language');
    await hide.click();
    await expect(page.getByText('Message hidden.')).toBeVisible();
    expect(hidden).toEqual({ reason: 'Abusive language' });
  });
});

test.describe('messaging and credits', () => {
  test('DLT templates are asked for in India, and credits link to packs', async ({ page }) => {
    await openTenant(page);
    let saved: Record<string, unknown> | null = null;
    const settings = {
      officeHoursMode: 'hold',
      officeHours: [{ weekday: 1, start: '15:00', end: '16:00' }],
      creditWarningLevel: 100,
      smsSenderId: null,
      dltEntityId: null,
      smsTemplates: {},
      whatsappTemplates: {},
      kinds: ['notice_published', 'ptm_reminder'],
      dltRequired: true,
      timezone: 'Asia/Kolkata',
    };
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/messaging/settings': () => ({ json: settings }),
      'PUT /v1/messaging/settings': (b) => {
        saved = b as Record<string, unknown>;
        return { json: settings };
      },
      'GET /v1/messaging/credits': () => ({
        json: {
          balances: { sms: 0, whatsapp: 40 },
          history: [],
          usage: [{ channel: 'sms', day: '2026-12-23', credits: 120, messages: 120 }],
          stoppedForCredits: { sms: 7 },
        },
      }),
    });
    await page.goto(`${WEB}/messaging`);
    await expect(page.getByText('SMS credits: 0. WhatsApp credits: 40.')).toBeVisible();
    await expect(page.getByText(/7 SMS messages were not sent/)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Buy credit packs' })).toHaveAttribute(
      'href',
      '/billing#credits',
    );
    await expectAccessible(page);
    await page.getByLabel('DLT principal entity ID').fill('1201159100000000001');
    await page.getByLabel('DLT template ID for notice_published').fill('1207161000000000001');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Saved.')).toBeVisible();
    expect(saved).toMatchObject({
      dltEntityId: '1201159100000000001',
      smsTemplates: { notice_published: '1207161000000000001' },
      whatsappTemplates: {},
    });
  });
});

test.describe('calendar and PTM', () => {
  test('a parent books a slot with their child’s teacher', async ({ page }) => {
    await openTenant(page);
    let booked: unknown = null;
    const slot = (id: string, h: number, b = false) => ({
      id,
      startsAt: soon(48 + h),
      endsAt: soon(48 + h + 0.25),
      booked: b,
      mine: b,
      student: b ? 'Aarav Shah' : null,
      studentId: b ? STUDENT : null,
    });
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/events': () => ({
        json: {
          timezone: 'Asia/Kolkata',
          events: [
            {
              id: EVENT,
              kind: 'ptm',
              title: 'Term 1 PTM',
              description: null,
              location: 'Hall',
              place: 'Class 8 Section A',
              startsAt: soon(48),
              endsAt: soon(51),
              allDay: false,
              canManage: false,
            },
          ],
          holidays: [],
          exams: [],
          canCreate: false,
        },
      }),
      [`GET /v1/events/${EVENT}`]: () => ({
        json: {
          id: EVENT,
          title: 'Term 1 PTM',
          description: null,
          location: 'Hall',
          startsAt: soon(48),
          endsAt: soon(51),
          slotMinutes: 15,
          cancelled: false,
          canManage: false,
          ptm: {
            teachers: [
              {
                membershipId: TEACHER_M,
                name: 'Meera Iyer',
                slots: [slot(SLOT1, 0, !!booked), slot(SLOT2, 0.25)],
              },
            ],
            children: [{ id: STUDENT, name: 'Aarav Shah', teacherIds: [TEACHER_M] }],
          },
        },
      }),
      [`POST /v1/ptm-slots/${SLOT1}/book`]: (b) => {
        booked = b;
        return { json: { booked: true } };
      },
    });
    await page.goto(`${WEB}/calendar`);
    // An evening run puts the three-hour PTM across midnight, so it is listed on both days.
    await expect(page.getByRole('link', { name: /Term 1 PTM/ }).first()).toBeVisible();
    await expectAccessible(page);
    await page.goto(`${WEB}/calendar/ptm?id=${EVENT}`);
    await expect(page.getByRole('heading', { name: 'Term 1 PTM' })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: /^Book/ }).first().click();
    await expect(page.getByText('Booked. You will get a reminder the day before.')).toBeVisible();
    expect(booked).toEqual({ studentId: STUDENT });
    await expect(page.getByRole('button', { name: 'Cancel booking' })).toBeVisible();
  });
});

test.describe('homework and the library', () => {
  const item = (over: Record<string, unknown> = {}) => ({
    id: HW,
    groupId: GROUP,
    group: 'Class 8 Section A',
    subjectId: SUBJECT,
    subject: 'Mathematics',
    title: 'Fractions worksheet',
    instructions: 'Do questions 1 to 10.',
    dueAt: soon(24),
    maxMarks: 10,
    allowLate: false,
    status: 'published',
    author: 'Meera Iyer',
    publishedAt: soon(-24),
    file: null,
    canManage: false,
    students: [],
    ...over,
  });

  test('a student submits their answer', async ({ page }) => {
    await openTenant(page);
    let submitted: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(STUDENT_ROLE) }),
      'GET /v1/assignments': () => ({
        json: { canCreate: false, assignments: [{ ...item(), mine: [] }] },
      }),
      [`GET /v1/assignments/${HW}`]: () => ({
        json: item({
          students: [
            {
              studentId: STUDENT,
              name: 'Aarav Shah',
              canSubmit: !submitted,
              submission: submitted
                ? {
                    id: SUB,
                    body: 'My answers',
                    file: null,
                    submittedAt: soon(0),
                    late: false,
                    status: 'submitted',
                    marks: null,
                    feedback: null,
                  }
                : null,
            },
          ],
        }),
      }),
      [`POST /v1/assignments/${HW}/submit`]: (b) => {
        submitted = b;
        return { status: 201, json: { id: SUB, late: false, status: 'submitted' } };
      },
    });
    await page.goto(`${WEB}/homework`);
    await expect(page.getByRole('link', { name: 'Fractions worksheet' })).toBeVisible();
    await expect(page.getByText(/To do/)).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('link', { name: 'Fractions worksheet' }).click();
    await expect(page.getByText('Do questions 1 to 10.')).toBeVisible();
    await expectAccessible(page);
    const submit = page.getByRole('button', { name: 'Submit', exact: true });
    await expect(submit).toBeDisabled();
    await page.getByLabel('Your answer').fill('My answers');
    await submit.click();
    await expect(page.getByText('Submitted.', { exact: true })).toBeVisible();
    expect(submitted).toEqual({ body: 'My answers' });
  });

  test('a teacher grades within the maximum and returns work with feedback', async ({ page }) => {
    await openTenant(page);
    const graded: unknown[] = [];
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      [`GET /v1/assignments/${HW}`]: () => ({ json: item({ canManage: true }) }),
      [`GET /v1/assignments/${HW}/submissions`]: () => ({
        json: {
          maxMarks: 10,
          students: [
            {
              studentId: STUDENT,
              name: 'Aarav Shah',
              admissionNo: 'A-101',
              submission: {
                id: SUB,
                body: 'My answers',
                file: null,
                submittedAt: soon(-1),
                late: false,
                status: 'submitted',
                marks: null,
                feedback: null,
              },
            },
          ],
        },
      }),
      [`POST /v1/submissions/${SUB}/grade`]: (b) => {
        graded.push(b);
        return { json: { id: SUB, status: 'graded' } };
      },
    });
    await page.goto(`${WEB}/homework/view?id=${HW}`);
    await expect(page.getByText('My answers')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Marks for Aarav Shah (out of 10)').fill('8');
    await page.getByRole('button', { name: 'Save grade' }).click();
    await expect(page.getByText('Graded.')).toBeVisible();
    expect(graded[0]).toEqual({ action: 'grade', marks: 8, feedback: null });
    await expect(page.getByRole('button', { name: 'Return to redo' })).toBeDisabled();
  });

  test('the library lists material and adds a link', async ({ page }) => {
    await openTenant(page);
    let added: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(TEACHER) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/materials': () => ({
        json: {
          canAdd: true,
          materials: [
            {
              id: 'm1',
              title: 'Fractions notes',
              description: null,
              kind: 'link',
              url: 'https://example.org/fractions',
              file: null,
              subjectId: SUBJECT,
              subject: 'Mathematics',
              groupId: null,
              group: null,
              author: 'Meera Iyer',
              createdAt: soon(-48),
              canManage: true,
            },
          ],
        },
      }),
      'GET /v1/library/recordings': () => ({ json: { available: false, recordings: [] } }),
      'POST /v1/materials': (b) => {
        added = b;
        return { status: 201, json: { id: 'm2' } };
      },
    });
    await page.goto(`${WEB}/library`);
    await expect(page.getByText('Fractions notes')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Subject').first().selectOption(SUBJECT);
    await expect(page.getByText('Class recordings are not in your plan.')).toBeVisible();
    const form = page.locator('form').last();
    await form.getByLabel('Subject').selectOption(SUBJECT);
    await form.getByLabel('Title').fill('Decimals video');
    await form.getByLabel('Or a link').fill('https://example.org/decimals');
    await form.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('Added to the library.')).toBeVisible();
    expect(added).toMatchObject({
      subjectId: SUBJECT,
      title: 'Decimals video',
      url: 'https://example.org/decimals',
    });
  });
});

test.describe('operations', () => {
  test('a worker cannot mark a task done without a photo', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(WORKER) }),
      [`GET /v1/service-tasks/${TASK}`]: () => ({
        json: {
          id: TASK,
          branchId: BRANCH,
          title: 'Fix the tap in Lab 2',
          description: null,
          category: 'plumbing',
          location: 'Lab 2',
          priority: 'high',
          status: 'open',
          dueOn: null,
          doneAt: null,
          createdAt: soon(-5),
          assigneeMembershipId: WORKER_M,
          assignee: 'Ravi Kumar',
          photoRequired: true,
          actions: {
            assign: false,
            start: true,
            done: true,
            reopen: false,
            cancel: false,
            note: true,
          },
          history: [
            { id: 'e1', kind: 'created', note: null, actor: 'Principal', at: soon(-5), files: [] },
          ],
        },
      }),
    });
    await page.goto(`${WEB}/operations/task?id=${TASK}`);
    await expect(page.getByRole('heading', { name: 'Fix the tap in Lab 2' })).toBeVisible();
    await expect(page.getByText('Add a photo of the finished work to mark it done.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Mark done' })).toBeDisabled();
    await expectAccessible(page);
  });

  test('the front desk checks a visitor in and out', async ({ page }) => {
    await openTenant(page);
    let checkedIn: Record<string, unknown> | null = null;
    let out = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/staff': () => ({
        json: [{ id: 's1', fullName: 'Meera Iyer', status: 'active', membershipId: TEACHER_M }],
      }),
      'GET /v1/visitors': () => ({
        json: {
          visitors:
            checkedIn && !out
              ? [
                  {
                    id: VISITOR,
                    name: 'Anita Rao',
                    phone: null,
                    purpose: 'Meeting',
                    host: 'Meera Iyer',
                    student: null,
                    idProof: null,
                    badgeNo: '12',
                    hasPhoto: false,
                    note: null,
                    checkedInAt: soon(0),
                    checkedOutAt: null,
                  },
                ]
              : [],
        },
      }),
      'POST /v1/visitors': (b) => {
        checkedIn = b as Record<string, unknown>;
        return { status: 201, json: { id: VISITOR } };
      },
      [`POST /v1/visitors/${VISITOR}/checkout`]: () => {
        out = true;
        return { json: { checkedOutAt: soon(0) } };
      },
    });
    await page.goto(`${WEB}/operations/visitors`);
    await expect(page.getByRole('heading', { name: 'Visitor log' })).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Name', { exact: true }).fill('Anita Rao');
    await page.getByLabel('Purpose').fill('Meeting');
    await page.getByLabel('To see', { exact: true }).selectOption({ label: 'Meera Iyer' });
    await page.getByLabel('Badge number').fill('12');
    await page.getByRole('button', { name: 'Check in', exact: true }).click();
    await expect(page.getByText('Anita Rao checked in.')).toBeVisible();
    expect(checkedIn).toMatchObject({
      branchId: BRANCH,
      name: 'Anita Rao',
      hostStaffId: 's1',
      badgeNo: '12',
    });
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Check out Anita Rao' }).click();
    await expect(page.getByText('Anita Rao checked out.')).toBeVisible();
  });
});

test.describe('reports and the dashboard', () => {
  test('a report is viewed as a table and scheduled weekly', async ({ page }) => {
    await openTenant(page);
    let scheduled: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/reports': () => ({
        json: {
          canSchedule: true,
          reports: [
            {
              key: 'attendance_summary',
              title: 'Attendance summary',
              description: 'Present and absent by class.',
              params: ['period', 'groupId'],
            },
          ],
        },
      }),
      'GET /v1/reports/attendance_summary': () => ({
        json: {
          key: 'attendance_summary',
          title: 'Attendance summary',
          subtitle: '2026-12-01 to 2026-12-24',
          numeric: [1, 2],
          header: ['Class', 'Present', 'Absent'],
          rows: [['Class 8 Section A', 380, 20]],
        },
      }),
      'GET /v1/report-schedules': () => ({ json: { schedules: [] } }),
      'GET /v1/report-schedules/recipients': () => ({
        json: { recipients: [{ membershipId: TEACHER_M, name: 'Meera Iyer' }] },
      }),
      'POST /v1/report-schedules': (b) => {
        scheduled = b as Record<string, unknown>;
        return { status: 201, json: { id: 'r1', nextRunAt: soon(48) } };
      },
    });
    await page.goto(`${WEB}/reports`);
    await page.getByLabel('Report').first().selectOption('attendance_summary');
    await page.getByRole('button', { name: 'View', exact: true }).click();
    await expect(page.getByRole('cell', { name: 'Class 8 Section A' })).toBeVisible();
    await expectAccessible(page);

    const form = page.locator('form').last();
    await form.getByLabel('Report').selectOption('attendance_summary');
    await form.getByLabel('Period').selectOption('last_7_days');
    await form.getByLabel('Meera Iyer').check();
    await form.getByRole('button', { name: 'Schedule', exact: true }).click();
    await expect(page.getByText('Report scheduled.')).toBeVisible();
    expect(scheduled).toMatchObject({
      reportKey: 'attendance_summary',
      params: { period: 'last_7_days' },
      frequency: 'weekly',
      weekday: 1,
      hour: 7,
      recipients: [TEACHER_M],
    });
  });

  test('the home dashboard shows a parent their child', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/announcements': () => ({ json: [] }),
      'GET /v1/announcements/active': () => ({ json: [] }),
      'GET /v1/dashboard': () => ({
        json: {
          asOf: soon(0),
          today: '2026-12-24',
          currency: 'INR',
          lite: false,
          branches: null,
          teacher: null,
          children: [
            {
              studentId: STUDENT,
              name: 'Aarav Shah',
              self: false,
              attendance: { today: 'present', rate30: 96.5 },
              fees: { dueMinor: 250000, overdueMinor: 0 },
              homeworkDue: [{ id: HW, title: 'Fractions worksheet', dueAt: soon(24) }],
              latestResult: null,
            },
          ],
          everyone: { unreadNotices: 2, unreadPosts: 1, upcomingEvents: [], ptmBookings: [] },
        },
      }),
    });
    await page.goto(`${WEB}/home`);
    await expect(page.getByRole('heading', { name: 'Aarav Shah' })).toBeVisible();
    await expect(page.getByText('96.5%')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Fractions worksheet' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Messages' })).toBeVisible();
    await expectAccessible(page);
  });

  test('notifications open their link, and all can be marked read', async ({ page }) => {
    await openTenant(page);
    let readAll = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/notifications/mine': () => ({
        json: {
          unread: readAll ? 0 : 1,
          notifications: [
            {
              id: 'n1',
              kind: 'chat_message',
              params: {},
              at: soon(-1),
              read: readAll,
              link: `/messages/thread?id=${CONV}`,
              title: 'New message',
              text: 'Meera Iyer sent you a message about Aarav Shah.',
            },
          ],
        },
      }),
      'POST /v1/notifications/read-all': () => {
        readAll = true;
        return { json: {} };
      },
    });
    await page.goto(`${WEB}/notifications`);
    await expect(
      page.getByRole('link', { name: 'Meera Iyer sent you a message about Aarav Shah.' }),
    ).toHaveAttribute('href', `/messages/thread?id=${CONV}`);
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Mark all as read' }).click();
    await expect(page.getByText('No unread notifications.')).toBeVisible();
  });

  test('device settings keep low-bandwidth mode', async ({ page }) => {
    await openTenant(page);
    await api(page, { 'GET /v1/tenant': () => ({ json: tenantView(PARENT) }) });
    await page.goto(`${WEB}/settings/device`);
    await expect(page.getByRole('heading', { name: 'This device', exact: true })).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Use low-bandwidth mode on this device').check();
    await page.reload();
    await expect(page.getByLabel('Use low-bandwidth mode on this device')).toBeChecked();
  });
});

test.describe('billing', () => {
  test('a credit pack is quoted with tax before paying', async ({ page }) => {
    await openTenant(page);
    let asked: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      'GET /v1/billing': () => ({
        json: {
          state: 'active',
          planKey: 'enterprise',
          planName: 'Enterprise',
          cycle: 'annual',
          limits: {},
          trialEndsAt: null,
          currentPeriodStart: soon(-24 * 100),
          currentPeriodEnd: soon(24 * 200),
          cancelAtPeriodEnd: false,
          pending: null,
          complimentary: null,
          coupon: null,
          currency: 'INR',
          recurringMinor: '0',
          billedStudents: 400,
          upgradeRequired: false,
          overPlanCap: false,
          usage: { activeStudents: 400, staff: 30, branches: 1 },
          paymentMethod: null,
          openInvoice: null,
          account: {
            legalName: 'Sunrise School',
            addressLine1: null,
            addressLine2: null,
            city: null,
            stateCode: '29',
            postalCode: null,
            gstin: null,
            billingEmail: null,
            billingPhone: null,
            country: 'IN',
          },
          taxRegime: 'gst_in',
          rate: { rate: '84.10000000', date: '2026-12-24' },
          plans: [],
        },
      }),
      'GET /v1/billing/invoices': () => ({ json: [] }),
      'GET /v1/billing/credit-packs': () => ({
        json: [
          {
            key: 'sms_5000',
            name: '5,000 SMS',
            description: null,
            credits: { sms: 5000 },
            currency: 'INR',
            unitMinor: '125000',
          },
        ],
      }),
      'POST /v1/billing/addon-quotes': (b) => {
        asked = b;
        return {
          json: {
            id: QUOTE,
            purpose: 'addon',
            addonName: '5,000 SMS',
            credits: { sms: 10000 },
            currency: 'INR',
            fxRate: '84.1',
            fxRateDate: '2026-12-24',
            lines: [
              {
                kind: 'addon',
                description: '5,000 SMS',
                quantity: 2,
                unitMinor: '125000',
                amountMinor: '250000',
              },
            ],
            taxes: [{ label: 'IGST 18%', amountMinor: '45000' }],
            subtotalMinor: '250000',
            taxMinor: '45000',
            totalMinor: '295000',
            expiresAt: soon(24),
          },
        };
      },
    });
    await page.goto(`${WEB}/billing#credits`);
    await expect(page.getByText('5,000 SMS', { exact: true })).toBeVisible();
    await page.getByLabel('How many of 5,000 SMS').fill('2');
    await page.getByRole('button', { name: 'Get a quote' }).click();
    await expect(page.getByText('10000 SMS credits and 0 WhatsApp credits')).toBeVisible();
    expect(asked).toEqual({ addonKey: 'sms_5000', quantity: 2 });
    await expectAccessible(page);
  });
});
