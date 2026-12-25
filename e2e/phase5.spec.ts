import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 5 screens: organisation setup in the tenant's own words, student lists and
 * records, bulk import with an error report, the admissions board, certificate print
 * view and parent consent. The exit check is here too: the same screens read
 * "Class 6 Section A" for a school and "JEE 2027 Morning Batch" for an institute.
 *
 * APIs are stood in for with page.route; the rules themselves (5,000-row import,
 * scopes, append-only consent, isolation) are in tests/integration/test/phase5.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000051';
const BRANCH = '00000000-0000-4000-8000-0000000000b1';
const YEAR = '00000000-0000-4000-8000-0000000000a1';
const G_TOP = '00000000-0000-4000-8000-0000000000c1';
const G_LEAF = '00000000-0000-4000-8000-0000000000c2';
const STUDENT = '00000000-0000-4000-8000-0000000000d1';
const ENQUIRY = '00000000-0000-4000-8000-0000000000e1';
const JOB = '00000000-0000-4000-8000-0000000000f1';
const CERT = '00000000-0000-4000-8000-0000000000f2';
const PURPOSE = '00000000-0000-4000-8000-0000000000f3';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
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

const kind = (singular: string, plural: string, style: 'prefix' | 'suffix' | 'none') => ({
  singular,
  plural,
  style,
});
const KINDS = {
  class: kind('Class', 'Classes', 'prefix'),
  section: kind('Section', 'Sections', 'prefix'),
  department_programme: kind('Programme', 'Programmes', 'none'),
  programme: kind('Programme', 'Programmes', 'none'),
  semester: kind('Semester', 'Semesters', 'prefix'),
  course: kind('Course', 'Courses', 'none'),
  batch: kind('Batch', 'Batches', 'suffix'),
};
const word = (singular: string, plural: string) => ({ singular, plural });

/** The terminology the API resolves for each organisation type (ADR 0007 §1). */
const ORGS = {
  school: {
    name: 'Sunrise School',
    orgType: 'school',
    country: 'IN',
    terms: {
      hierarchy: ['class', 'section'],
      kinds: KINDS,
      student: word('Student', 'Students'),
      guardian: word('Parent', 'Parents'),
      staff: word('Staff member', 'Staff'),
      academicYear: word('Academic year', 'Academic years'),
      term: word('Term', 'Terms'),
      lite: false,
    },
    top: { kind: 'class', name: '6' },
    leaf: { kind: 'section', name: 'A' },
    display: 'Class 6 Section A',
  },
  coaching: {
    name: 'Apex Institute',
    orgType: 'coaching',
    country: 'US',
    terms: {
      hierarchy: ['course', 'batch'],
      kinds: KINDS,
      student: word('Learner', 'Learners'),
      guardian: word('Parent', 'Parents'),
      staff: word('Faculty member', 'Faculty'),
      academicYear: word('Session', 'Sessions'),
      term: word('Term', 'Terms'),
      lite: false,
    },
    top: { kind: 'course', name: 'JEE 2027' },
    leaf: { kind: 'batch', name: 'Morning' },
    display: 'JEE 2027 Morning Batch',
  },
} as const;
type Org = (typeof ORGS)[keyof typeof ORGS];

const ADMIN_PERMS = {
  'org.structure.view': ['tenant'],
  'org.structure.manage': ['tenant'],
  'tenant.settings.manage': ['tenant'],
  'branches.manage': ['tenant'],
  'students.view': ['tenant'],
  'students.manage': ['tenant'],
  'guardians.manage': ['tenant'],
  'staff.view': ['tenant'],
  'admissions.view': ['tenant'],
  'admissions.manage': ['tenant'],
  'org.import': ['tenant'],
  'documents.issue': ['tenant'],
  'consent.manage': ['tenant'],
  'members.manage': ['tenant'],
};

const tenantView = (org: Org, permissions: Record<string, string[]>, lite = false) => ({
  tenant: {
    id: TENANT_ID,
    name: org.name,
    orgType: org.orgType,
    subscriptionState: 'active',
    country: org.country,
    timezone: 'Asia/Kolkata',
    planKey: 'growth',
    trialEndsAt: null,
    upgradeRequired: false,
    terminology: { ...org.terms, lite },
  },
  permissions,
  features: {},
  impersonation: null,
});

const structure = (org: Org) => ({
  orgType: org.orgType,
  terminology: org.terms,
  overrides: {},
  branches: [
    {
      id: BRANCH,
      name: 'Main campus',
      code: null,
      address: null,
      phone: null,
      workingDays: [1, 2, 3, 4, 5, 6],
      archived: false,
      canManage: true,
    },
  ],
  departments: [],
  subjects: [],
  academicYears: [
    {
      id: YEAR,
      name: '2026-27',
      startsOn: '2026-04-01',
      endsOn: '2027-03-31',
      isCurrent: true,
      closed: false,
    },
  ],
  groups: [
    {
      id: G_TOP,
      branchId: BRANCH,
      parentId: null,
      departmentId: null,
      academicYearId: YEAR,
      kind: org.top.kind,
      name: org.top.name,
      code: null,
      capacity: null,
      roomId: null,
      sortOrder: 0,
      archived: false,
      displayName: org.display.replace(/ (Section A|Morning Batch)$/, ''),
    },
    {
      id: G_LEAF,
      branchId: BRANCH,
      parentId: G_TOP,
      departmentId: null,
      academicYearId: YEAR,
      kind: org.leaf.kind,
      name: org.leaf.name,
      code: null,
      capacity: 40,
      roomId: null,
      sortOrder: 0,
      archived: false,
      displayName: org.display,
    },
  ],
});

async function openTenant(page: Page, org: Org) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: org.name, region: 'in', apiUrl: REGION },
  );
}

const baseHandlers = (org: Org): Record<string, Handler> => ({
  'GET /v1/tenant': () => ({ json: tenantView(org, ADMIN_PERMS) }),
  'GET /v1/structure': () => ({ json: structure(org) }),
  'GET /v1/holidays': () => ({ json: [] }),
  'GET /v1/rooms': () => ({ json: [] }),
  'GET /v1/bell-schedules': () => ({ json: [] }),
  [`GET /v1/academic-years/${YEAR}/terms`]: () => ({ json: [] }),
  'GET /v1/calendar/days': () => ({
    json: [
      { date: '2026-12-24', working: true, reason: null },
      { date: '2026-12-25', working: false, reason: 'Christmas' },
      { date: '2026-12-26', working: true, reason: null },
      { date: '2026-12-27', working: false, reason: 'weekly_off' },
    ],
  }),
  'GET /v1/students': () => ({
    json: {
      total: 1,
      students: [
        {
          id: STUDENT,
          fullName: 'Asha Verma',
          admissionNo: '1042',
          rollNo: '7',
          groupId: G_LEAF,
          group: org.display,
          branchId: BRANCH,
          status: 'active',
          hasAccount: false,
        },
      ],
    },
  }),
});

test.describe('the same screens in each organisation’s words', () => {
  for (const org of Object.values(ORGS)) {
    test(`${org.orgType}: setup and the student list read “${org.display}”`, async ({ page }) => {
      await openTenant(page, org);
      await api(page, baseHandlers(org));

      await page.goto(`${WEB}/organisation/setup`);
      await expect(
        page.getByRole('heading', { name: 'Organisation setup', level: 1 }),
      ).toBeVisible();
      // The group card is titled with the levels' plural names, and the tree uses the labels.
      const levels = org.terms.hierarchy.map((k) => org.terms.kinds[k].plural).join(' / ');
      await expect(page.getByRole('heading', { name: levels })).toBeVisible();
      const leafLabel = org.leaf.kind === 'batch' ? 'Morning Batch' : 'Section A';
      await expect(page.getByRole('listitem').filter({ hasText: leafLabel }).first()).toBeVisible();
      // The terminology preview strings the levels together the same way.
      await expect(page.getByText('A group will read as:').locator('strong')).toHaveText(
        org.display,
      );
      await expectAccessible(page);

      await page.goto(`${WEB}/students`);
      await expect(
        page.getByRole('heading', { name: org.terms.student.plural, level: 1 }),
      ).toBeVisible();
      await expect(page.getByRole('cell', { name: org.display })).toBeVisible();
      await expectAccessible(page);
    });
  }

  test('home links use the words, and lite mode hides branches, admissions and certificates', async ({
    page,
  }) => {
    const org = ORGS.coaching;
    await openTenant(page, org);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(org, ADMIN_PERMS, true) }),
      'GET /v1/announcements': () => ({ json: [] }),
      'GET /v1/announcements/active': () => ({ json: [] }),
    });
    await page.goto(`${WEB}/home`);
    await expect(page.getByRole('link', { name: 'Learners' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Faculty' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Admissions' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Certificates and ID cards' })).toHaveCount(0);
  });
});

test.describe('organisation setup', () => {
  test('add a section under a class, with a live preview of its full name', async ({ page }) => {
    const org = ORGS.school;
    await openTenant(page, org);
    let created: Record<string, unknown> | undefined;
    await api(page, {
      ...baseHandlers(org),
      'POST /v1/groups': (body) => {
        created = body as Record<string, unknown>;
        return { json: { id: '00000000-0000-4000-8000-0000000000c9' } };
      },
    });
    await page.goto(`${WEB}/organisation/setup`);
    await page.getByLabel('Inside').selectOption({ label: 'Class 6' });
    await page.getByLabel('Section name').fill('B');
    await expect(page.getByText('It will read as “Section B”.')).toBeVisible();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(page.getByText('Section B added.')).toBeVisible();
    expect(created).toMatchObject({
      branchId: BRANCH,
      parentId: G_TOP,
      kind: 'section',
      name: 'B',
      academicYearId: YEAR,
    });
  });

  test('the month view marks holidays and weekly offs', async ({ page }) => {
    await openTenant(page, ORGS.school);
    await api(page, baseHandlers(ORGS.school));
    await page.goto(`${WEB}/organisation/setup`);
    const month = page.getByRole('region', { name: 'Working days by month' });
    await expect(month.getByText('Christmas')).toBeVisible();
    await expect(month.getByText('Weekly off')).toBeVisible();
    await expect(month.getByText('2 working days this month.')).toBeVisible();
  });
});

test.describe('bulk import', () => {
  test('check a file, see the problems, and download the error report', async ({ page }) => {
    const org = ORGS.school;
    await openTenant(page, org);
    let uploaded = '';
    let polls = 0;
    const job = (status: string) => ({
      id: JOB,
      status,
      entity: 'students',
      mode: 'validate',
      filename: 'students.csv',
      result:
        status === 'succeeded'
          ? {
              total: 5000,
              valid: 4990,
              imported: 0,
              failed: 10,
              guardiansCreated: 0,
              errors: [
                { row: 12, column: 'Section', value: 'Z', message: 'No such section in Class 6' },
              ],
              hasErrorReport: true,
            }
          : null,
      error: null,
      createdAt: '2026-12-24T10:00:00Z',
      finishedAt: null,
    });
    await api(page, {
      ...baseHandlers(org),
      'GET /v1/imports': () => {
        if (!uploaded) return { json: [] };
        polls++;
        return { json: [job(polls > 1 ? 'succeeded' : 'running')] };
      },
      'POST /v1/imports': (_b, route) => {
        uploaded = decodeURIComponent(route.request().headers()['x-file-name'] ?? '');
        expect(new URL(route.request().url()).searchParams.get('mode')).toBe('validate');
        return { json: { id: JOB, status: 'queued' } };
      },
      [`GET /v1/imports/${JOB}/errors`]: () => ({ json: { url: `${WEB}/status`, expiresAt: '' } }),
    });
    await page.goto(`${WEB}/imports`);
    await expect(
      page.getByRole('heading', { name: 'Import students and staff', level: 1 }),
    ).toBeVisible();
    await page.getByLabel('File').setInputFiles({
      name: 'students.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('Name,Class,Section\nAsha,6,A\n'),
    });
    await page.getByRole('button', { name: 'Check the file' }).click();
    await expect(page.getByText('Checking. The result appears below.')).toBeVisible();
    expect(uploaded).toBe('students.csv');
    await expect(page.getByText('No such section in Class 6')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByText('4990')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Download the error report' }).click();
    await page.waitForURL(`${WEB}/status`);
  });
});

test.describe('admissions', () => {
  test('the board groups enquiries, and admitting one opens the new record', async ({ page }) => {
    const org = ORGS.school;
    await openTenant(page, org);
    let moved: Record<string, unknown> | undefined;
    const enquiry = {
      id: ENQUIRY,
      number: 7,
      branchId: BRANCH,
      academicYearId: YEAR,
      groupId: G_LEAF,
      group: org.display,
      childName: 'Kabir Rao',
      dateOfBirth: null,
      gender: null,
      guardianName: 'Meera Rao',
      guardianPhone: '9812345678',
      guardianEmail: null,
      relationship: 'mother',
      source: 'walk_in',
      visitAt: null,
      testAt: null,
      testScore: null,
      offerExpiresOn: '2027-01-15',
      notes: null,
      createdAt: '2026-12-01T10:00:00Z',
      updatedAt: '2026-12-20T10:00:00Z',
      canManage: true,
    };
    await api(page, {
      ...baseHandlers(org),
      'GET /v1/admissions': () => ({
        json: { counts: { offer: 1 }, enquiries: [{ ...enquiry, stage: 'offer' }] },
      }),
      [`GET /v1/admissions/${ENQUIRY}`]: () => ({
        json: {
          ...enquiry,
          stage: moved ? 'admitted' : 'offer',
          next: moved ? [] : ['admitted', 'rejected', 'withdrawn'],
          studentId: moved ? STUDENT : null,
          events: [
            {
              from: null,
              to: 'enquiry',
              note: null,
              at: '2026-12-01T10:00:00Z',
              actor: 'Front desk',
            },
          ],
        },
      }),
      [`POST /v1/admissions/${ENQUIRY}/stage`]: (body) => {
        moved = body as Record<string, unknown>;
        return { json: { id: ENQUIRY, stage: 'admitted', studentId: STUDENT } };
      },
    });
    await page.goto(`${WEB}/admissions`);
    const offer = page.getByRole('region', { name: 'Offer (1)' });
    await expect(offer.getByRole('link', { name: '#7 Kabir Rao' })).toBeVisible();
    await expect(offer.getByText(org.display)).toBeVisible();
    await expectAccessible(page);

    await offer.getByRole('link', { name: '#7 Kabir Rao' }).click();
    await expect(page.getByRole('heading', { name: '#7 Kabir Rao', level: 1 })).toBeVisible();
    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: 'Move to Admitted' }).click();
    await expect(page.getByRole('link', { name: 'Open the record' })).toBeVisible();
    expect(moved).toMatchObject({ stage: 'admitted', groupId: G_LEAF });
  });
});

test.describe('certificates', () => {
  test('a revoked certificate is stamped as revoked and values stay plain text', async ({
    page,
  }) => {
    await openTenant(page, ORGS.school);
    await api(page, {
      ...baseHandlers(ORGS.school),
      [`GET /v1/certificates/${CERT}`]: () => ({
        json: {
          id: CERT,
          kind: 'bonafide',
          serial: 'BC-0001',
          title: 'Bonafide certificate',
          studentId: STUDENT,
          blocks: [
            { type: 'heading', spans: [{ text: 'Sunrise School', bold: false }] },
            {
              type: 'paragraph',
              lines: [
                [
                  { text: 'This is to certify that ', bold: false },
                  { text: '<b>Asha</b>', bold: true },
                ],
              ],
            },
            { type: 'signature' },
          ],
          issuedAt: '2026-12-24T10:00:00Z',
          revokedAt: '2026-12-24T12:00:00Z',
          revokeReason: 'Issued in error',
        },
      }),
    });
    await page.goto(`${WEB}/certificates/view?id=${CERT}`);
    await expect(
      page.getByRole('heading', { name: 'Bonafide certificate · BC-0001' }),
    ).toBeVisible();
    // A value that looks like markup is shown as text, never parsed.
    await expect(page.getByText('<b>Asha</b>')).toBeVisible();
    await expect(page.getByText(/Revoked on .*Issued in error/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Print' })).toHaveCount(0);
    await expectAccessible(page);
  });
});

test.describe('consent', () => {
  test('a parent gives consent, then can withdraw it', async ({ page }) => {
    const org = ORGS.school;
    await openTenant(page, org);
    let status: 'pending' | 'given' = 'pending';
    const answers: unknown[] = [];
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(org, { 'consent.give': ['linked_children'] }) }),
      'GET /v1/consent/mine': () => ({
        json: {
          students: [
            {
              id: STUDENT,
              fullName: 'Asha Verma',
              purposes: [
                {
                  id: PURPOSE,
                  key: 'photos_publications',
                  title: 'Photos in school publications',
                  description: 'We may use photos of your child in the newsletter.',
                  version: 1,
                  required: false,
                  archived: false,
                  status,
                  answeredVersion: status === 'given' ? 1 : null,
                  outdated: false,
                  givenBy: status === 'given' ? 'Meera Rao' : null,
                  method: status === 'given' ? 'online' : null,
                  at: status === 'given' ? '2026-12-24T10:00:00Z' : null,
                },
              ],
            },
          ],
        },
      }),
      'POST /v1/consent/mine': (body) => {
        answers.push(body);
        status = 'given';
        return { json: { id: 'x' } };
      },
    });
    await page.goto(`${WEB}/consent/mine`);
    await expect(
      page.getByRole('heading', { name: 'Photos in school publications' }),
    ).toBeVisible();
    await expect(page.getByText('Not answered')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: /Give consent/ }).click();
    await expect(
      page.getByText('Your answer for Photos in school publications is saved.'),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /Withdraw consent/ })).toBeVisible();
    expect(answers).toEqual([{ studentId: STUDENT, purposeId: PURPOSE, status: 'given' }]);
  });
});
