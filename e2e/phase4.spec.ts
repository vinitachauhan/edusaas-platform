import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 4 screens: help (articles, requests with attachments, rating), the public status
 * page, announcement banners, the owner's data page and "Your data"; in the Admin console,
 * the support queue, a ticket with its tenant context and linked issue, and data requests.
 *
 * The APIs are stood in for with page.route, so these run without databases; the rules
 * themselves (SLA across time zones and holidays, escalation sync, exports, deletion) are
 * covered by tests/integration/test/phase4.test.ts.
 */

const WEB = 'http://localhost:3000';
const ADMIN = 'http://localhost:3001';
const REGION_IN = 'http://localhost:4000';
const CONTROL = 'http://localhost:4400';
const TENANT_ID = '00000000-0000-4000-8000-000000000041';
const TICKET_ID = '00000000-0000-4000-8000-0000000000a1';
const REQUEST_ID = '00000000-0000-4000-8000-0000000000d1';
const STAFF_ID = '00000000-0000-4000-8000-0000000000bb';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
}

type Handler = (body: unknown, route: Route) => { status?: number; json?: unknown } | undefined;

/** Answers an API origin from the browser, with CORS as the real APIs send it. */
async function api(
  page: Page,
  origin: string,
  appOrigin: string,
  handlers: Record<string, Handler>,
) {
  const cors = {
    'access-control-allow-origin': appOrigin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers':
      'content-type, x-eds-csrf, x-tenant-id, x-file-name, authorization',
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  };
  await page.route(`${origin}/**`, async (route) => {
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

const tenantView = (permissions: Record<string, string[]>) => ({
  tenant: {
    id: TENANT_ID,
    name: 'Sunrise School',
    orgType: 'school',
    subscriptionState: 'active',
    country: 'IN',
    planKey: 'growth',
    planFeatures: [],
    limits: {},
    trialEndsAt: null,
    upgradeRequired: false,
  },
  permissions,
  features: {},
  impersonation: null,
});
const OWNER = {
  'support.contact': ['organisation'],
  'data.export': ['organisation'],
  'privacy.requests.manage': ['organisation'],
  'tenant.billing.manage': ['organisation'],
};

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise School', region: 'in', apiUrl: REGION_IN },
  );
}

const article = {
  slug: 'add-a-section',
  title: 'Add a section to a class',
  summary: 'Sections split a class into groups.',
  category: 'getting_started',
};

test.describe('help for signed-in people', () => {
  test('search articles, ask with an attachment, and see the request listed', async ({ page }) => {
    await openTenant(page);
    let created: { subject?: string; attachments?: Array<{ key: string }> } | undefined;
    let uploadedName = '';
    const requests: unknown[] = [];
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView(OWNER) }),
      'GET /v1/support/kb/categories': () => ({
        json: [{ category: 'getting_started', articles: 1 }],
      }),
      'GET /v1/support/kb/search': () => ({ json: [article] }),
      'GET /v1/support/tickets': () => ({ json: requests }),
      'POST /v1/support/attachments': (_b, route) => {
        uploadedName = decodeURIComponent(route.request().headers()['x-file-name'] ?? '');
        return {
          status: 201,
          json: {
            key: `support/${TENANT_ID}/f1/error.png`,
            name: uploadedName,
            size: 12,
            contentType: 'image/png',
          },
        };
      },
      'POST /v1/support/tickets': (b) => {
        created = b as typeof created;
        requests.push({
          id: TICKET_ID,
          number: 'T-000042',
          subject: created?.subject,
          status: 'open',
          requester_name: 'Asha Rao',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          canRate: false,
        });
        return { status: 201, json: { id: TICKET_ID, number: 'T-000042' } };
      },
    });

    await page.goto(`${WEB}/help`);
    await expect(page.getByRole('heading', { name: 'Help', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Add a section to a class' })).toBeVisible();
    await expect(page.getByText('No requests yet.')).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Ask for help' }).click();
    await page.getByLabel('Subject').fill('Cannot add a section');
    // Articles are suggested from the subject before sending.
    await expect(page.getByText('These articles might answer it:')).toBeVisible();
    await page.getByLabel('What is it about?').selectOption('how_to');
    await page.getByLabel("What's happening?").fill('The add button does nothing.');
    await page.getByLabel(/Attachments/).setInputFiles({
      name: 'error.png',
      mimeType: 'image/png',
      buffer: Buffer.from('fake-png-data'),
    });
    await expect(page.getByText('error.png (1 KB)')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Send request' }).click();

    await expect(
      page.getByText("Request T-000042 sent. We'll reply by email and on this page."),
    ).toBeVisible();
    expect(uploadedName).toBe('error.png');
    expect(created).toMatchObject({
      subject: 'Cannot add a section',
      attachments: [{ key: `support/${TENANT_ID}/f1/error.png` }],
    });
    await expect(page.getByRole('link', { name: 'T-000042' })).toBeVisible();
  });

  test('a resolved request shows the reply and takes a rating', async ({ page }) => {
    await openTenant(page);
    let rated: unknown;
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView(OWNER) }),
      [`GET /v1/support/tickets/${TICKET_ID}`]: () => ({
        json: {
          id: TICKET_ID,
          number: 'T-000042',
          subject: 'Cannot add a section',
          status: rated ? 'closed' : 'resolved',
          priority: 'P3',
          category: 'how_to',
          requesterName: 'Asha Rao',
          createdAt: '2027-01-25T11:30:00Z',
          mine: true,
          canRate: !rated,
          csatScore: rated ? 5 : null,
          messages: [
            {
              id: 'm1',
              from: 'you',
              authorName: 'Asha Rao',
              body: 'The add button does nothing.',
              attachments: [],
              createdAt: '2027-01-25T11:30:00Z',
            },
            {
              id: 'm2',
              from: 'support',
              authorName: 'Meera (EduSaaS support)',
              body: 'Fixed: refresh the page.',
              attachments: [],
              createdAt: '2027-01-27T05:00:00Z',
            },
          ],
        },
      }),
      [`POST /v1/support/tickets/${TICKET_ID}/rate`]: (b) => {
        rated = b;
        return { json: { ok: true } };
      },
    });

    await page.goto(`${WEB}/help/request?id=${TICKET_ID}`);
    await expect(
      page.getByRole('heading', { name: 'T-000042 · Cannot add a section' }),
    ).toBeVisible();
    await expect(page.getByText('Fixed: refresh the page.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Still need help?' })).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Very satisfied').check();
    await page.getByRole('button', { name: 'Send rating' }).click();
    await expect(page.getByText('Thank you for your feedback.')).toBeVisible();
    expect(rated).toEqual({ score: 5, comment: null });
  });
});

test.describe('public pages', () => {
  test('the status page shows components, a live incident and planned maintenance', async ({
    page,
  }) => {
    await api(page, CONTROL, WEB, {
      'GET /v1/public/status': () => ({
        json: {
          generatedAt: new Date().toISOString(),
          overall: 'partial_outage',
          components: [
            { key: 'web', name: 'Web app', description: '', region: null, status: 'operational' },
            {
              key: 'api_in',
              name: 'India API',
              description: 'Data in India',
              region: 'in',
              status: 'partial_outage',
            },
          ],
          active: [
            {
              id: 'i1',
              kind: 'incident',
              title: 'Slow report cards',
              status: 'identified',
              impact: 'major',
              components: ['api_in'],
              scheduledStart: null,
              scheduledEnd: null,
              startedAt: new Date().toISOString(),
              resolvedAt: null,
              updates: [
                {
                  status: 'identified',
                  body: 'A slow query; fix rolling out.',
                  at: new Date().toISOString(),
                },
              ],
            },
          ],
          scheduled: [
            {
              id: 'i2',
              kind: 'maintenance',
              title: 'Database upgrade',
              status: 'scheduled',
              impact: 'none',
              components: ['web'],
              scheduledStart: '2027-02-01T20:30:00Z',
              scheduledEnd: '2027-02-01T21:30:00Z',
              startedAt: new Date().toISOString(),
              resolvedAt: null,
              updates: [
                { status: 'scheduled', body: 'About an hour.', at: new Date().toISOString() },
              ],
            },
          ],
          history: [],
        },
      }),
    });
    await page.goto(`${WEB}/status`);
    await expect(page.getByText('Some services are down')).toBeVisible();
    await expect(page.getByText('Slow report cards')).toBeVisible();
    await expect(page.getByText('India API (IN)')).toBeVisible();
    await expect(page.getByText('Database upgrade')).toBeVisible();
    await expectAccessible(page);
  });

  test('help works signed out with public articles', async ({ page }) => {
    await api(page, CONTROL, WEB, {
      'GET /v1/public/kb/categories': () => ({ json: [] }),
      'GET /v1/public/kb/search': () => ({ json: [article] }),
      'GET /v1/public/kb/articles/add-a-section': () => ({
        json: {
          ...article,
          updated_at: '2027-01-01T00:00:00Z',
          html: '<p>Open <strong>Classes</strong>, then choose Add section.</p>',
        },
      }),
      'POST /v1/public/kb/articles/add-a-section/feedback': () => ({ status: 204 }),
    });
    await page.goto(`${WEB}/help`);
    await expect(
      page.getByText('Sign in to your organisation to ask EduSaaS support.'),
    ).toBeVisible();
    await page.getByRole('link', { name: 'Add a section to a class' }).click();
    await expect(page.getByRole('heading', { name: 'Add a section to a class' })).toBeVisible();
    await page.getByRole('button', { name: 'Yes' }).click();
    await expect(page.getByText('Thanks for letting us know.')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('organisation pages', () => {
  test('home shows EduSaaS announcements and the new links', async ({ page }) => {
    await openTenant(page);
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView(OWNER) }),
      'GET /v1/announcements': () => ({
        json: [
          {
            id: 'a1',
            title: 'Maintenance on Sunday',
            kind: 'maintenance',
            html: '<p>Read-only from 02:00 to 03:00 IST.</p>',
            endsAt: null,
            dismissible: false,
          },
          {
            id: 'a2',
            title: 'New: report cards',
            kind: 'feature',
            html: '<p>Try them now.</p>',
            endsAt: null,
            dismissible: true,
          },
        ],
      }),
    });
    await page.goto(`${WEB}/home`);
    const banners = page.getByRole('region', { name: 'Announcements from EduSaaS' });
    await expect(banners.getByText('Maintenance on Sunday')).toBeVisible();
    await banners.getByRole('button', { name: 'Dismiss "New: report cards"' }).click();
    await expect(banners.getByText('New: report cards')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Help and support' })).toBeVisible();
    await expect(
      page.getByRole('link', { name: 'Export or close the organisation' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'Privacy requests' })).toBeVisible();
    await expectAccessible(page);
  });

  test('the owner exports everything and downloads the ZIP', async ({ page }) => {
    await openTenant(page);
    const rows: Array<Record<string, unknown>> = [];
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView(OWNER) }),
      'GET /v1/org/data/requests': () => ({ json: rows }),
      'POST /v1/org/data/export': () => {
        rows.push({
          id: REQUEST_ID,
          number: 'DR-000007',
          kind: 'tenant_export',
          status: 'completed',
          file: {
            size: 2_400_000,
            sha256: 'ab'.repeat(32),
            expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          },
          confirmedAt: null,
          scheduledFor: null,
          createdAt: new Date().toISOString(),
          completedAt: new Date().toISOString(),
        });
        return { status: 201, json: { id: REQUEST_ID, number: 'DR-000007' } };
      },
    });
    await page.goto(`${WEB}/organisation/data`);
    await expect(page.getByRole('heading', { name: 'Organisation data' })).toBeVisible();
    await expect(page.getByText('Nothing yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Start export' }).click();
    await expect(page.getByText('Export started. It appears below when ready.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Download (2.3 MB)' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Close the organisation…' })).toBeVisible();
    await expectAccessible(page);
  });

  test('a member asks for a copy of their data', async ({ page }) => {
    await openTenant(page);
    const mine: Array<Record<string, unknown>> = [];
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView({ 'support.contact': ['organisation'] }) }),
      'GET /v1/privacy/mine': () => ({ json: mine }),
      'POST /v1/privacy/mine': (b) => {
        const r = {
          id: 'p1',
          number: 'PR-00003',
          kind: (b as { kind: string }).kind,
          status: 'received',
          channel: 'self_service',
          subjectUserId: 'u1',
          subjectName: 'Asha Rao',
          subjectContact: null,
          description: (b as { description: string }).description,
          response: null,
          outcome: null,
          dueAt: '2027-02-24T00:00:00Z',
          overdue: false,
          dataJobId: null,
          createdAt: new Date().toISOString(),
          completedAt: null,
        };
        mine.push(r);
        return { status: 201, json: r };
      },
    });
    await page.goto(`${WEB}/my-data`);
    await expect(page.getByRole('heading', { name: 'Your data' })).toBeVisible();
    await page.getByLabel('Details').fill('Please send me everything you hold about me.');
    await page.getByRole('button', { name: 'Send request' }).click();
    await expect(page.getByText(/Request PR-00003 sent/)).toBeVisible();
    await expect(page.getByText('PR-00003 · A copy of my data')).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('admin console support desk', () => {
  const me = (permissions: string[]) => ({
    id: STAFF_ID,
    email: 'agent@edusaas.test',
    displayName: 'Meera',
    status: 'active',
    roles: [{ id: 'r0', name: 'Support', templateKey: 'support_l2' }],
    permissions,
    mfa: { satisfiedThisSession: true, methods: ['totp'], passkeys: [], recoveryCodesLeft: 10 },
    environment: 'local',
  });
  const meta = {
    queues: [
      { key: 'general', name: 'General', tier: 'L1', active: true },
      { key: 'engineering', name: 'Engineering', tier: 'L3', active: true },
    ],
    agents: [{ id: STAFF_ID, display_name: 'Meera' }],
    canned: [
      { id: '00000000-0000-4000-8000-0000000000c1', title: 'Refresh the page', queue_key: null },
    ],
    tracker: 'linear',
  };
  const ticket = {
    id: TICKET_ID,
    number: 'T-000042',
    subject: 'Cannot add a section',
    status: 'escalated',
    priority: 'P2',
    category: 'bug',
    channel: 'in_app',
    queue_key: 'engineering',
    tenant_id: TENANT_ID,
    tenant_name: 'Sunrise School',
    plan_key: 'growth',
    country: 'IN',
    tenant_timezone: 'Asia/Kolkata',
    requester_name: 'Asha Rao',
    requester_email: 'asha@sunrise.test',
    requester_phone: null,
    requester_roles: ['Owner'],
    assignee_staff_id: STAFF_ID,
    assigneeName: 'Meera',
    first_response_due_at: '2027-01-27T05:30:00Z',
    first_response_breached_at: null,
    first_responded_at: '2027-01-26T05:00:00Z',
    resolution_due_at: null,
    resolution_breached_at: null,
    sla_paused_at: null,
    csat_score: null,
    csat_comment: null,
    created_at: '2027-01-25T11:30:00Z',
  };

  test('the queue lists tickets most urgent first and opens one with context and its issue', async ({
    page,
  }) => {
    await api(page, CONTROL, ADMIN, {
      'GET /v1/auth/me': () => ({
        json: me(['platform.tickets.work', 'platform.tickets.assign', 'platform.sla.view']),
      }),
      'GET /v1/support/meta': () => ({ json: meta }),
      'GET /v1/support/tickets': () => ({
        json: {
          tickets: [
            {
              ...ticket,
              id: '00000000-0000-4000-8000-0000000000a2',
              number: 'T-000040',
              subject: 'Fees page blank',
              status: 'open',
              priority: 'P1',
              first_response_breached_at: '2027-01-25T09:00:00Z',
              assignee_name: null,
              updated_at: '2027-01-25T09:00:00Z',
            },
            { ...ticket, assignee_name: 'Meera', updated_at: '2027-01-27T05:00:00Z' },
          ],
          hasMore: false,
        },
      }),
      [`GET /v1/support/tickets/${TICKET_ID}`]: () => ({
        json: {
          ticket,
          messages: [
            {
              id: 'm1',
              kind: 'requester',
              author_name: 'Asha Rao',
              body: 'The add button does nothing.',
              channel: 'in_app',
              attachments: [
                {
                  region: 'in',
                  key: `support/${TENANT_ID}/f1/error.png`,
                  name: 'error.png',
                  size: 2048,
                  contentType: 'image/png',
                },
              ],
              created_at: '2027-01-25T11:30:00Z',
            },
            {
              id: 'm2',
              kind: 'note',
              author_name: 'Meera',
              body: 'Looks like a permissions bug.',
              channel: 'staff',
              attachments: [],
              created_at: '2027-01-26T05:00:00Z',
            },
          ],
          events: [
            {
              id: '1',
              kind: 'escalated',
              from_value: 'general',
              to_value: 'engineering',
              actor_name: 'Meera',
              at: '2027-01-26T05:10:00Z',
            },
          ],
          issues: [
            {
              id: 'l1',
              tracker: 'linear',
              key: 'ENG-1',
              url: 'https://linear.app/edusaas/issue/ENG-1',
              title: 'Add section button inert',
              status: 'In Progress',
              status_category: 'in_progress',
              synced_at: '2027-01-26T06:00:00Z',
            },
          ],
          impersonations: [],
        },
      }),
      [`GET /v1/support/context/${TENANT_ID}`]: () => ({
        json: {
          tenant: {
            id: TENANT_ID,
            name: 'Sunrise School',
            subdomain: 'sunrise',
            region: 'in',
            country: 'IN',
            orgType: 'school',
            status: 'active',
            planKey: 'growth',
            subscriptionState: 'active',
            isDemo: false,
          },
          people: {
            timezone: 'Asia/Kolkata',
            members: 140,
            staff: 18,
            owner: { name: 'Asha Rao' },
          },
          billing: {
            state: 'active',
            planName: 'Growth',
            cycle: 'annual',
            currentPeriodEnd: null,
            trialEndsAt: null,
            overPlanCap: false,
            openInvoice: null,
          },
          errors: {
            configured: true,
            issues: [
              {
                id: 's1',
                title: 'TypeError: cannot read section',
                level: 'error',
                count: '12',
                lastSeen: '2027-01-26T04:00:00Z',
                permalink: 'https://sentry.io/issues/s1',
              },
            ],
          },
          tickets: [
            {
              id: TICKET_ID,
              number: 'T-000042',
              subject: 'Cannot add a section',
              status: 'escalated',
              priority: 'P2',
              created_at: '2027-01-25T11:30:00Z',
            },
          ],
          openDataRequests: [],
        },
      }),
    });

    await page.goto(`${ADMIN}/support`);
    await expect(page.getByRole('heading', { name: 'Support desk' })).toBeVisible();
    const rows = page.getByRole('row');
    await expect(rows.nth(1)).toContainText('T-000040');
    await expect(rows.nth(1)).toContainText('Breached');
    await expectAccessible(page);

    await page.getByRole('link', { name: 'T-000042' }).click();
    await expect(
      page.getByRole('heading', { name: 'T-000042 · Cannot add a section' }),
    ).toBeVisible();
    // The linked issue shows its synced status; internal notes are marked as such.
    await expect(page.getByRole('link', { name: 'ENG-1' })).toBeVisible();
    await expect(page.getByText('In Progress')).toBeVisible();
    await expect(page.getByText('Internal note', { exact: false }).first()).toBeVisible();
    await expect(page.getByText('Escalations go to linear.')).toBeVisible();
    // The tenant context panel: plan, people and recent errors.
    await expect(page.getByText('Growth · active · annual')).toBeVisible();
    await expect(page.getByText('140 members, 18 staff')).toBeVisible();
    await expect(page.getByRole('link', { name: 'TypeError: cannot read section' })).toBeVisible();
    await expectAccessible(page);
  });

  test('a second person must approve a deletion', async ({ page }) => {
    await api(page, CONTROL, ADMIN, {
      'GET /v1/auth/me': () => ({
        json: me(['platform.data_requests.manage', 'platform.tenants.delete']),
      }),
      [`GET /v1/data-requests/${REQUEST_ID}`]: () => ({
        json: {
          id: REQUEST_ID,
          number: 'DR-000009',
          kind: 'tenant_deletion',
          status: 'awaiting_approval',
          tenantId: TENANT_ID,
          tenantName: 'Sunrise School',
          subdomain: 'sunrise',
          requesterName: 'Meera',
          requestedByStaffId: STAFF_ID,
          dueAt: '2027-02-24T00:00:00Z',
          overdue: false,
          details: {},
          file: null,
          confirmedAt: '2027-01-26T05:00:00Z',
          approvedAt: null,
          scheduledFor: null,
          completedAt: null,
          cancelledAt: null,
          createdAt: '2027-01-25T05:00:00Z',
          exportRequest: {
            id: '00000000-0000-4000-8000-0000000000d0',
            number: 'DR-000008',
            status: 'completed',
          },
          events: [
            { id: '1', kind: 'created', data: {}, at: '2027-01-25T05:00:00Z', actor_name: 'Meera' },
          ],
        },
      }),
    });
    await page.goto(`${ADMIN}/data-requests/view?id=${REQUEST_ID}`);
    await expect(
      page.getByRole('heading', { name: 'DR-000009 · Organisation deletion' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve deletion' })).toBeDisabled();
    await expect(
      page
        .getByText('Someone other than the person who recorded this request must approve it.')
        .first(),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: 'DR-000008 · Completed' })).toBeVisible();
    await expectAccessible(page);
  });
});
