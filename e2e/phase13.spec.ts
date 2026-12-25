import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 13 screens: Enterprise API keys, the custom domain and the legal terms.
 *
 * APIs are stood in for with page.route; the rules (excluded permissions, DNS proof,
 * versioned acceptance) are in tests/integration/test/phase13.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const BRANCH = '00000000-0000-4000-8000-000000001301';
const ROLE = '00000000-0000-4000-8000-000000001302';
const KEY_ID = '00000000-0000-4000-8000-000000001303';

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

test.describe('Enterprise settings', () => {
  test('creating an API key previews what it may do and shows the key once', async ({ page }) => {
    await openTenant(page);
    let created: unknown = null;
    let keys: unknown[] = [];
    const apiKey = {
      id: KEY_ID,
      name: 'Tally export',
      roleId: ROLE,
      roleName: 'Accountant',
      scopeType: 'tenant',
      branchId: null,
      keyPrefix: 'eak_ab12cd34',
      ipAllowlist: ['203.0.113.0/24'],
      expiresAt: null,
      lastUsedAt: null,
      lastUsedIp: null,
      createdAt: '2026-12-25T05:00:00.000Z',
      revokedAt: null,
    };
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'api_keys.manage': ['tenant'],
          'roles.view': ['tenant'],
          'org.structure.view': ['tenant'],
        }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/api-keys': () => ({ json: { keys } }),
      'GET /v1/roles': () => ({
        json: [
          {
            id: ROLE,
            name: 'Accountant',
            allowed_scopes: ['tenant', 'branch'],
            default_scope: 'tenant',
            enabled: true,
          },
        ],
      }),
      'GET /v1/api-keys/preview': () => ({
        json: {
          permissions: ['fees.view', 'fees.collect', 'students.view'],
          excluded: ['fees.refund', 'payouts.approve'],
        },
      }),
      'POST /v1/api-keys': (b) => {
        created = b;
        keys = [apiKey];
        return {
          status: 201,
          json: {
            apiKey,
            key: 'eak_ab12cd34_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG',
            permissions: [],
            excluded: [],
          },
        };
      },
    });

    await page.goto(`${WEB}/settings/api-keys`);
    await expect(page.getByText('No keys yet.')).toBeVisible();
    await expect(page.getByText('This key will hold 3 permissions.')).toBeVisible();
    await expect(page.getByText('payouts.approve')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('textbox', { name: 'Name' }).fill('Tally export');
    await page.getByLabel('Only from these addresses (optional)').fill('203.0.113.0/24');
    await page.getByRole('button', { name: 'Create key' }).click();
    await expect
      .poll(() => created)
      .toEqual({
        name: 'Tally export',
        roleId: ROLE,
        branchId: null,
        expiresAt: null,
        ipAllowlist: ['203.0.113.0/24'],
      });
    await expect(
      page.getByText('eak_ab12cd34_0123456789abcdefghijklmnopqrstuvwxyzABCDEFG'),
    ).toBeVisible();
    await expect(page.getByText('Only from 203.0.113.0/24')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'I have stored it' }).click();
    await expect(page.getByText('eak_ab12cd34_0123456789')).toHaveCount(0);
  });

  test('a custom domain is added, its DNS records shown, then verified', async ({ page }) => {
    await openTenant(page);
    let state: Record<string, unknown> = { domain: null };
    const records = [
      {
        type: 'TXT',
        name: '_edusaas.portal.sunrise.org',
        value: 'edusaas-verify=abcdefghijklmnopqrstuvwxyz012345',
      },
      { type: 'CNAME', name: 'portal.sunrise.org', value: 'custom-in.example.com' },
    ];
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView({ 'tenant.settings.manage': ['tenant'] }) }),
      'GET /v1/settings/custom-domain': () => ({ json: state }),
      'PUT /v1/settings/custom-domain': (b) => {
        state = { domain: (b as { domain: string }).domain, verified: false, records };
        return { json: state };
      },
      'POST /v1/settings/custom-domain/verify': () => {
        state = { ...state, verified: true };
        return { json: state };
      },
    });
    await page.goto(`${WEB}/settings/domain`);
    await expectAccessible(page);
    await page.getByLabel('Domain', { exact: true }).fill('portal.sunrise.org');
    await page.getByRole('button', { name: 'Add domain' }).click();
    await expect(page.getByText('Waiting for verification.')).toBeVisible();
    await expect(page.getByText('custom-in.example.com')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Verify' }).click();
    await expect(
      page.getByText('Verified: your organisation is served on this domain.'),
    ).toBeVisible();
  });

  test('the DPA is accepted only after confirming it was read', async ({ page }) => {
    await openTenant(page);
    let accepted: unknown = null;
    const doc = {
      key: 'dpa',
      title: 'Data Processing Agreement',
      version: '2026-12-25',
      path: '/legal/dpa-2026-12-25.html',
      accepted: null as null | { at: string; by: string },
      previous: [],
    };
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView({ 'tenant.settings.manage': ['tenant'] }) }),
      'GET /v1/settings/legal': () => ({
        json: { documents: [doc], outstanding: doc.accepted ? 0 : 1 },
      }),
      'POST /v1/settings/legal/accept': (b) => {
        accepted = b;
        doc.accepted = { at: '2026-12-25T06:00:00.000Z', by: 'School Owner' };
        return {
          status: 201,
          json: { document: 'dpa', version: doc.version, accepted: doc.accepted },
        };
      },
    });
    await page.goto(`${WEB}/settings/legal`);
    await expect(page.getByText('1 document(s) wait for your acceptance.')).toBeVisible();
    await expectAccessible(page);
    const accept = page.getByRole('button', { name: 'Accept Data Processing Agreement' });
    await expect(accept).toBeDisabled();
    await page
      .getByLabel(
        'I have read the Data Processing Agreement and accept it on behalf of my organisation.',
      )
      .check();
    await accept.click();
    await expect.poll(() => accepted).toEqual({ document: 'dpa', version: '2026-12-25' });
    await expect(page.getByText(/Accepted by School Owner on/)).toBeVisible();
    await expectAccessible(page);
  });

  test('the legal documents themselves are readable pages', async ({ page }) => {
    for (const path of [
      '/legal/dpa-2026-12-25.html',
      '/legal/us-student-privacy-2026-12-25.html',
      '/legal/privacy-notice-in.html',
      '/legal/privacy-notice-us.html',
    ]) {
      await page.goto(`${WEB}${path}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await expect(page.getByText('Draft for legal review.')).toBeVisible();
      await expectAccessible(page);
    }
  });
});
