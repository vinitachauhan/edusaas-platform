import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 7 screens: entering marks (and a change after the lock date, which needs a
 * reason), a result set's sign-off and publish blockers, analytics, a parent's
 * results (one withheld), and a student taking an online test.
 *
 * APIs are stood in for with page.route; the rules themselves (Flow 5, versioned
 * schemes, background compute for 5,000 students, audit of post-lock edits, auto
 * grading, isolation) are in tests/integration/test/phase7.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000071';
const GROUP = '00000000-0000-4000-8000-0000000007c1';
const COMPONENT = '00000000-0000-4000-8000-0000000007d1';
const ASSESSMENT = '00000000-0000-4000-8000-0000000007a1';
const SET = '00000000-0000-4000-8000-0000000007e1';
const TEST = '00000000-0000-4000-8000-0000000007f1';
const MATHS = '00000000-0000-4000-8000-000000000791';
const SCIENCE = '00000000-0000-4000-8000-000000000792';
const S1 = '00000000-0000-4000-8000-0000000007b1';
const S2 = '00000000-0000-4000-8000-0000000007b2';
const Q1 = '00000000-0000-4000-8000-000000000781';
const Q2 = '00000000-0000-4000-8000-000000000782';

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

const word = (singular: string, plural: string) => ({ singular, plural });
const tenantView = (
  permissions: Record<string, string[]>,
  enabledModules: string[] | null = null,
) => ({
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
    enabledModules,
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

const HOD = {
  'assessments.view': ['department'],
  'marks.enter': ['department'],
  'marks.moderate': ['department'],
  'marks.edit_after_lock': ['department'],
};
const PRINCIPAL = {
  'assessments.view': ['branch'],
  'results.view': ['branch'],
  'results.compute': ['branch'],
  'results.publish': ['branch'],
  'report_cards.sign_principal': ['branch'],
  'analytics.view': ['branch'],
};
const PARENT = { 'results.view': ['linked_children'] };
const STUDENT = { 'online_tests.take': ['self'], 'results.view': ['self'] };

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION },
  );
}

const sheet = (over: Record<string, unknown> = {}) => ({
  assessment: {
    id: ASSESSMENT,
    name: 'Term 1 exam',
    lockOn: '2026-12-20',
    locksAt: '2026-12-20T18:29:59.999Z',
  },
  component: { id: COMPONENT, name: 'Theory', subjectName: 'Science', maxMarks: 80, passMarks: 27 },
  group: { id: GROUP, name: 'Class 8 Section A' },
  sheet: { status: 'approved', returnedNote: null, submittedAt: null, approvedAt: null },
  locked: true,
  can: {
    enter: false,
    moderate: false,
    editAfterLock: true,
    submit: false,
    markModerated: false,
    approve: false,
    return: false,
  },
  students: [
    { id: S1, name: 'Aarav Shah', rollNo: '1', score: 61, status: 'scored' },
    { id: S2, name: 'Diya Rao', rollNo: '2', score: null, status: 'absent' },
  ],
  ...over,
});

test.describe('marks', () => {
  test('a change after the lock date needs a reason and sends it', async ({ page }) => {
    await openTenant(page);
    let saved: { reason?: string; marks?: unknown[] } | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(HOD) }),
      'GET /v1/marks/sheet': () => ({ json: sheet() }),
      'PUT /v1/marks/sheet': (b) => {
        saved = b as typeof saved;
        return { json: { changed: 1 } };
      },
    });
    await page.goto(`${WEB}/marks/sheet?componentId=${COMPONENT}&groupId=${GROUP}`);
    await expect(
      page.getByText(/Marks are locked\. Any change you make needs a reason/),
    ).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Score for Aarav Shah').fill('64');
    const save = page.getByRole('button', { name: 'Save marks' });
    await expect(save).toBeDisabled();
    await page.getByLabel(/Reason for the change/).fill('Re-totalled after a recheck');
    await save.click();
    await expect(page.getByText('Marks saved.')).toBeVisible();
    expect(saved).toMatchObject({
      reason: 'Re-totalled after a recheck',
      marks: [{ studentId: S1, status: 'scored', score: 64 }],
    });
  });
});

const setDetail = (over: Record<string, unknown> = {}) => ({
  id: SET,
  name: 'Term 1 result',
  groupName: 'Class 8',
  status: 'computed',
  revision: 2,
  publishedRevision: null,
  stale: false,
  computedAt: '2026-12-24T05:00:00.000Z',
  publishedAt: null,
  rankScope: 'section',
  scheme: { name: 'CBSE', versionId: 'v1', version: 1, latestVersionId: 'v2', latestVersion: 2 },
  assessments: [{ id: ASSESSMENT, name: 'Term 1 exam', weight: 1 }],
  job: null,
  outcomes: { pass: 1, fail: 0, incomplete: 1 },
  sections: [{ groupId: GROUP, groupName: 'Class 8 Section A', classSigned: null, canSign: false }],
  principalSigned: null,
  holds: 0,
  holdForFeeDues: false,
  blockers: ['sheets_pending', 'principal_not_signed'],
  can: {
    edit: true,
    compute: true,
    signPrincipal: true,
    publish: true,
    hold: false,
    analytics: true,
  },
  ...over,
});

const subjectRow = (subjectId: string, percent: number | null, grade: string | null) => ({
  subjectId,
  status: percent === null ? 'missing' : 'graded',
  percent,
  grade,
  points: null,
  credits: null,
  passed: percent === null ? null : percent >= 33,
  assessments: [],
  parts: [],
});

test.describe('results', () => {
  test('a result set lists what blocks publishing and the principal can sign', async ({ page }) => {
    await openTenant(page);
    let signed: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      [`GET /v1/results/sets/${SET}`]: () => ({
        json: signed
          ? setDetail({
              principalSigned: { name: 'Priya Nair', at: '2026-12-24T06:00:00.000Z' },
              blockers: ['sheets_pending'],
            })
          : setDetail(),
      }),
      [`GET /v1/results/sets/${SET}/rows`]: () => ({
        json: {
          revision: 2,
          subjects: [
            { id: MATHS, name: 'Mathematics' },
            { id: SCIENCE, name: 'Science' },
          ],
          rows: [
            {
              studentId: S1,
              name: 'Aarav Shah',
              rollNo: '1',
              groupName: 'Class 8 Section A',
              percentage: 82.5,
              grade: 'A2',
              gpa: null,
              outcome: 'pass',
              rank: 1,
              percentile: 75,
              subjects: [subjectRow(MATHS, 85, 'A2'), subjectRow(SCIENCE, 80, 'A2')],
              remark: null,
              hold: null,
              canRemark: false,
              canHold: false,
            },
            {
              studentId: S2,
              name: 'Diya Rao',
              rollNo: '2',
              groupName: 'Class 8 Section A',
              percentage: null,
              grade: null,
              gpa: null,
              outcome: 'incomplete',
              rank: null,
              percentile: null,
              subjects: [subjectRow(MATHS, 70, 'B1'), subjectRow(SCIENCE, null, null)],
              remark: null,
              hold: null,
              canRemark: false,
              canHold: false,
            },
          ],
        },
      }),
      [`POST /v1/results/sets/${SET}/sign`]: (b) => {
        signed = b;
        return { status: 201, json: { ok: true } };
      },
    });
    await page.goto(`${WEB}/results/set?id=${SET}`);
    await expect(page.getByText('Some mark sheets are not approved yet.')).toBeVisible();
    await expect(page.getByText('The principal has not signed off.')).toBeVisible();
    await expect(page.getByText('version 2 is available')).toBeVisible();
    await expect(page.getByRole('row', { name: /Diya Rao/ })).toContainText('Missing');
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Sign as principal' }).click();
    await expect(page.getByText('Signed.')).toBeVisible();
    expect(signed).toEqual({ kind: 'principal' });
    await expect(page.getByText(/signed by Priya Nair/)).toBeVisible();
    await expect(page.getByText('The principal has not signed off.')).toHaveCount(0);
  });

  test('analytics are tables a screen reader can follow', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PRINCIPAL) }),
      [`GET /v1/results/sets/${SET}/analytics`]: () => ({
        json: {
          revision: 2,
          metric: 'percentage',
          students: 2,
          outcomes: { pass: 1, fail: 0, incomplete: 1 },
          overall: {
            average: 82.5,
            highest: 82.5,
            lowest: 82.5,
            grades: [
              { grade: 'A1', count: 0 },
              { grade: 'A2', count: 1 },
            ],
          },
          subjects: [
            {
              subjectId: MATHS,
              subjectName: 'Mathematics',
              graded: 2,
              average: 77.5,
              highest: 85,
              lowest: 70,
              passRate: 100,
              grades: [
                { grade: 'A2', count: 1 },
                { grade: 'B1', count: 1 },
              ],
            },
          ],
          sections: [
            {
              groupId: GROUP,
              groupName: 'Class 8 Section A',
              students: 2,
              average: 82.5,
              highest: 82.5,
              lowest: 82.5,
              passRate: 50,
            },
          ],
        },
      }),
    });
    await page.goto(`${WEB}/results/analytics?id=${SET}`);
    await expect(page.getByRole('row', { name: /Mathematics/ })).toContainText('77.5%');
    await expect(page.getByText('2 students')).toBeVisible();
    await expectAccessible(page);
  });

  test('a parent sees one child’s result and a withheld notice for another', async ({ page }) => {
    await openTenant(page);
    let asked = '';
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/results/mine': () => ({
        json: {
          results: [
            {
              resultSetId: SET,
              name: 'Term 1 result',
              academicYear: '2026-27',
              publishedAt: '2026-12-24T08:00:00.000Z',
              studentId: S1,
              studentName: 'Aarav Shah',
              withheld: false,
              holdReason: null,
              reportCard: true,
              result: {
                percentage: 82.5,
                grade: 'A2',
                gpa: null,
                cgpa: null,
                outcome: 'pass',
                rank: 1,
                percentile: null,
                attendance: { total: 80, present: 76, late: 2, percent: 97.5 },
                remark: 'Keeps improving.',
                basis: 'percentage',
                aggregate: 'percentage',
                assessments: [{ id: ASSESSMENT, name: 'Term 1 exam', weight: 1 }],
                subjects: [
                  {
                    ...subjectRow(MATHS, 85, 'A2'),
                    subjectName: 'Mathematics',
                    assessments: [
                      { assessmentId: ASSESSMENT, score: 68, max: 80, percent: 85, absent: false },
                    ],
                  },
                ],
              },
            },
            {
              resultSetId: SET,
              name: 'Term 1 result',
              academicYear: '2026-27',
              publishedAt: '2026-12-24T08:00:00.000Z',
              studentId: S2,
              studentName: 'Diya Rao',
              withheld: true,
              result: null,
            },
          ],
        },
      }),
      [`GET /v1/results/sets/${SET}/report-cards/${S1}`]: (_b, route) => {
        asked = route.request().url();
        return { json: { url: `${WEB}/help` } };
      },
    });
    await page.goto(`${WEB}/results/mine`);
    await expect(page.getByRole('row', { name: /Mathematics/ })).toContainText('68 / 80');
    await expect(page.getByText('Keeps improving.')).toBeVisible();
    await expect(page.getByText(/This result is being held by the school/)).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: /Download report card/ }).click();
    await page.waitForURL(`${WEB}/help`);
    expect(asked).toContain(`/report-cards/${S1}`);
  });

  test('home links results and online tests only when the plan has them', async ({ page }) => {
    await openTenant(page);
    let modules: string[] | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(STUDENT, modules) }),
      'GET /v1/announcements': () => ({ json: [] }),
    });
    await page.goto(`${WEB}/home`);
    await expect(page.getByRole('link', { name: 'Results' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Online tests' })).toBeVisible();

    modules = ['people', 'attendance'];
    await page.reload();
    await expect(page.getByRole('link', { name: 'Notifications' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Results' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Online tests' })).toHaveCount(0);
  });
});

const paper = (answers: Record<string, string[]>, submitted = false) => ({
  test: {
    id: TEST,
    title: 'Fractions quiz',
    instructions: 'Answer every question.',
    subjectName: 'Mathematics',
    groupName: 'Class 8 Section A',
    closesAt: '2099-01-01T00:00:00.000Z',
    negativeMarking: 0.25,
  },
  attempt: {
    startedAt: new Date().toISOString(),
    deadlineAt: new Date(Date.now() + 20 * 60_000).toISOString(),
    submittedAt: submitted ? new Date().toISOString() : null,
    state: submitted ? 'submitted' : 'in_progress',
    score: submitted ? 2 : null,
    maxScore: submitted ? 3 : null,
    scoreHiddenUntilClose: false,
    summary: null,
  },
  questions: [
    {
      id: Q1,
      number: 1,
      text: 'What is 1/2 + 1/4?',
      options: [
        { id: 'a', text: '3/4' },
        { id: 'b', text: '2/6' },
      ],
      multiple: false,
      marks: 2,
      answer: answers[Q1] ?? [],
    },
    {
      id: Q2,
      number: 2,
      text: 'Which are equal to 1/2?',
      options: [
        { id: 'a', text: '2/4' },
        { id: 'b', text: '3/6' },
        { id: 'c', text: '2/3' },
      ],
      multiple: true,
      marks: 1,
      answer: answers[Q2] ?? [],
    },
  ],
});

test.describe('online tests', () => {
  test('a student starts, answers (autosaved) and submits a test', async ({ page }) => {
    await openTenant(page);
    let started = false;
    const answers: Record<string, string[]> = {};
    let submitted = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(STUDENT) }),
      [`GET /v1/online-tests/${TEST}/attempt`]: () =>
        started
          ? { json: paper(answers, submitted) }
          : { status: 404, json: { error: { code: 'not_found', message: 'Attempt not found' } } },
      [`POST /v1/online-tests/${TEST}/start`]: () => {
        started = true;
        return { status: 201, json: paper(answers) };
      },
      [`PUT /v1/online-tests/${TEST}/answers`]: (b) => {
        Object.assign(answers, (b as { answers: Record<string, string[]> }).answers);
        return { json: { saved: 1 } };
      },
      [`POST /v1/online-tests/${TEST}/submit`]: () => {
        submitted = true;
        return { status: 201, json: paper(answers, true) };
      },
    });
    await page.goto(`${WEB}/online-tests/take?id=${TEST}`);
    await expect(page.getByText(/The timer starts when you press Start/)).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Start the test' }).click();

    await expect(page.getByText(/Wrong answers lose 0.25 of the question/)).toBeVisible();
    await page.getByRole('radio', { name: '3/4' }).check();
    await expect(page.getByText('Answer saved.')).toBeVisible();
    await page
      .getByRole('group', { name: /Which are equal to 1\/2/ })
      .getByRole('checkbox', { name: '2/4' })
      .check();
    await page
      .getByRole('group', { name: /Which are equal to 1\/2/ })
      .getByRole('checkbox', { name: '3/6' })
      .check();
    await expect.poll(() => answers[Q2]?.length).toBe(2);
    expect(answers[Q1]).toEqual(['a']);
    await expect(page.getByText('2 of 2 answered')).toBeVisible();
    await expectAccessible(page);

    page.once('dialog', (d) => void d.accept());
    await page.getByRole('button', { name: 'Submit the test' }).click();
    await expect(page.getByText('Test submitted.')).toBeVisible();
    await expect(page.getByText(/your score 2 of 3/)).toBeVisible();
    await expect(page.getByRole('radio', { name: '3/4' })).toBeDisabled();
  });
});
