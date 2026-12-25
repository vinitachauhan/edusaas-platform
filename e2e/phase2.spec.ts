import { generateKeyPairSync, randomBytes } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 2 screens: tenant sign-in (password, passkey second step), the tenant switcher,
 * the impersonation banner, and the Admin console's sign-in and navigation.
 *
 * The APIs are stood in for with page.route, so these run without databases; the rules
 * behind them (approval, time limits, break-glass) are covered by tests/integration.
 */

const WEB = 'http://localhost:3000';
const ADMIN = 'http://localhost:3001';
const EDGE = 'http://localhost:4100';
const REGION_IN = 'http://localhost:4000';
const CONTROL = 'http://localhost:4400';

const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
async function expectAccessible(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(WCAG).analyze();
  expect(results.violations).toEqual([]);
}

type Handler = (body: unknown, route: Route) => { status?: number; json?: unknown } | undefined;

/** Answers an API origin from the browser, including CORS with credentials as the real APIs do. */
async function api(
  page: Page,
  origin: string,
  appOrigin: string,
  handlers: Record<string, Handler>,
) {
  const cors = {
    'access-control-allow-origin': appOrigin,
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': 'content-type, x-eds-csrf, x-tenant-id, authorization',
    'access-control-allow-methods': 'GET, POST, PATCH, PUT, DELETE, OPTIONS',
  };
  await page.route(`${origin}/**`, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const path = new URL(req.url()).pathname;
    const handler = handlers[`${req.method()} ${path}`];
    const body = req.postData() ? (JSON.parse(req.postData()!) as unknown) : undefined;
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

const TENANTS = {
  tenants: [
    {
      tenantId: '00000000-0000-4000-8000-000000000001',
      name: 'Greenfield School',
      subdomain: 'greenfield',
      orgType: 'school',
      subscriptionState: 'active',
      roles: ['Parent'],
      region: 'in',
      apiUrl: REGION_IN,
    },
    {
      tenantId: '00000000-0000-4000-8000-000000000002',
      name: 'Apex Coaching',
      subdomain: 'apex',
      orgType: 'coaching',
      subscriptionState: 'active',
      roles: ['Parent'],
      region: 'us',
      apiUrl: 'http://localhost:4010',
    },
  ],
  unavailableRegions: [],
};

const tenantView = (impersonation: unknown) => ({
  tenant: {
    id: TENANTS.tenants[0]!.tenantId,
    name: 'Greenfield School',
    orgType: 'school',
    subscriptionState: 'active',
    country: 'IN',
  },
  permissions: { 'attendance.view': ['own_children'] },
  features: { 'attendance.v2': true },
  impersonation,
});

test.describe('tenant sign-in', () => {
  test('identify, password, then a passkey as the second step, then the switcher', async ({
    page,
    context,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', 'Virtual authenticators need Chromium');

    // A platform authenticator holding one discoverable passkey for localhost.
    const cdp = await context.newCDPSession(page);
    await cdp.send('WebAuthn.enable');
    const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });
    const credentialId = randomBytes(16);
    const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({
      format: 'der',
      type: 'pkcs8',
    });
    await cdp.send('WebAuthn.addCredential', {
      authenticatorId,
      credential: {
        credentialId: credentialId.toString('base64'),
        isResidentCredential: true,
        rpId: 'localhost',
        privateKey: privateKey.toString('base64'),
        userHandle: randomBytes(16).toString('base64'),
        signCount: 0,
      },
    });

    let passkeyProof: { id?: string } | undefined;
    await api(page, EDGE, WEB, {
      'GET /v1/sso/providers': () => ({ json: { providers: ['google', 'microsoft'] } }),
      'POST /v1/login/password': () => ({
        json: {
          status: 'mfa_required',
          mfaToken: 'in.mfa-token',
          methods: ['passkey', 'totp', 'recovery'],
        },
      }),
      'POST /v1/login/mfa/passkey/options': () => ({
        json: {
          challenge: randomBytes(32).toString('base64url'),
          rpId: 'localhost',
          allowCredentials: [],
          userVerification: 'preferred',
          timeout: 60_000,
        },
      }),
      'POST /v1/login/mfa': (b) => {
        passkeyProof = (b as { passkey?: { id: string } }).passkey;
        return { json: { status: 'signed_in', regions: ['in', 'us'] } };
      },
      'GET /v1/tenants': () => ({ json: TENANTS }),
    });

    await page.goto(`${WEB}/sign-in`);
    await expect(page.getByRole('link', { name: 'Continue with Google' })).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Email or mobile number').fill('parent@example.test');
    await page.getByRole('button', { name: 'Password', exact: true }).click();
    await page.getByLabel('Password').fill('correct horse battery staple');
    await page.getByRole('button', { name: 'Sign in with password' }).click();

    await expect(page.getByRole('heading', { name: 'Two-step verification' })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Use a passkey' }).first().click();

    await expect(page).toHaveURL(`${WEB}/switch`);
    expect(passkeyProof?.id).toBe(credentialId.toString('base64url'));
    await expect(page.getByRole('button', { name: 'Open Greenfield School' })).toBeVisible();
    await expect(page.getByText('Data stored in the United States')).toBeVisible();
    await expectAccessible(page);
  });

  test('falls back to a recovery code', async ({ page }) => {
    let code: string | undefined;
    await api(page, EDGE, WEB, {
      'GET /v1/sso/providers': () => ({ json: { providers: [] } }),
      'POST /v1/login/mfa': (b) => {
        code = (b as { code: string }).code;
        return { json: { status: 'signed_in', regions: ['in'] } };
      },
      'GET /v1/tenants': () => ({ json: TENANTS }),
    });
    // The SSO callback hands the second step over in the #fragment.
    await page.goto(`${WEB}/sign-in#mfa=in.mfa-token&methods=totp,recovery`);
    await expect(page).toHaveURL(`${WEB}/sign-in`); // the fragment is removed at once
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    await page.getByLabel('Recovery code').fill('abcd-efgh-ijkl');
    await page.getByRole('button', { name: 'Verify' }).click();
    await expect(page).toHaveURL(`${WEB}/switch`);
    expect(code).toBe('abcd-efgh-ijkl');
  });

  test('explains an SSO sign-in that found no account', async ({ page }) => {
    await api(page, EDGE, WEB, {
      'GET /v1/sso/providers': () => ({ json: { providers: ['google'] } }),
    });
    await page.goto(`${WEB}/sign-in?sso_error=sso_no_account`);
    await expect(
      page.getByRole('alert').filter({ hasText: 'No EduSaaS account uses that email address' }),
    ).toBeVisible();
  });

  test('opening an organisation exchanges an assertion for a regional session', async ({
    page,
  }) => {
    let assertion: string | undefined;
    await api(page, EDGE, WEB, {
      'GET /v1/tenants': () => ({ json: TENANTS }),
      'POST /v1/assertions': () => ({
        json: { region: 'in', assertion: 'signed.assertion', apiUrl: REGION_IN },
      }),
    });
    await api(page, REGION_IN, WEB, {
      'POST /v1/auth/session': (b) => {
        assertion = (b as { assertion: string }).assertion;
        return { json: { ok: true } };
      },
      'GET /v1/tenant': () => ({ json: tenantView(null) }),
    });
    await page.goto(`${WEB}/switch`);
    await page.getByRole('button', { name: 'Open Greenfield School' }).click();
    await expect(page).toHaveURL(`${WEB}/home`);
    expect(assertion).toBe('signed.assertion');
    await expect(page.getByRole('heading', { level: 1 })).toContainText('Greenfield School');
    await expectAccessible(page);
  });
});

test.describe('impersonation banner', () => {
  test('cannot be dismissed, shows the ticket and time left, and ends the session', async ({
    page,
  }) => {
    let loggedOut = false;
    await page.addInitScript(
      (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
      {
        tenantId: TENANTS.tenants[0]!.tenantId,
        name: 'Greenfield School',
        region: 'in',
        apiUrl: REGION_IN,
        impersonation: true,
      },
    );
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          staffName: 'Asha (Support)',
          ticketRef: 'SUP-1042',
          endsAt: new Date(Date.now() + 30 * 60_000).toISOString(),
        }),
      }),
      'POST /v1/auth/logout': () => {
        loggedOut = true;
        return { status: 204 };
      },
    });
    await page.goto(`${WEB}/home`);
    const banner = page.getByRole('region', { name: 'End session' });
    await expect(banner).toContainText('support ticket SUP-1042');
    await expect(banner).toContainText('Platform staff: Asha (Support)');
    await expect(banner).toContainText(/Ends in (29|30) minutes/);
    await expect(banner.getByRole('button', { name: /close|dismiss/i })).toHaveCount(0);
    await expectAccessible(page);

    await banner.getByRole('button', { name: 'End session' }).click();
    await expect(page.getByText('The support session has ended')).toBeVisible();
    expect(loggedOut).toBe(true);
  });
});

test.describe('admin console', () => {
  const me = (permissions: string[], roles: string[]) => ({
    id: '00000000-0000-4000-8000-0000000000aa',
    email: 'agent@edusaas.test',
    displayName: 'Asha',
    status: 'active',
    roles: roles.map((name, i) => ({ id: `r${i}`, name, templateKey: null })),
    permissions,
    mfa: { satisfiedThisSession: true, methods: ['totp'], passkeys: [], recoveryCodesLeft: 10 },
    environment: 'local',
  });
  const tenants = {
    tenants: [
      {
        id: TENANTS.tenants[0]!.tenantId,
        name: 'Greenfield School',
        subdomain: 'greenfield',
        region: 'in',
        orgType: 'school',
        status: 'active',
        isDemo: true,
        createdAt: '2026-12-01T00:00:00Z',
      },
    ],
    hasMore: false,
  };

  test('staff sign in with password and an authenticator code, and see only what their role allows', async ({
    page,
  }) => {
    let signedIn = false;
    await api(page, CONTROL, ADMIN, {
      'GET /v1/auth/providers': () => ({ json: { providers: ['google'] } }),
      'POST /v1/auth/login/password': () => ({
        json: { status: 'mfa_required', mfaToken: 'staff-mfa', methods: ['totp'] },
      }),
      'POST /v1/auth/login/mfa': (b) => {
        expect(b).toEqual({ mfaToken: 'staff-mfa', code: '123456' });
        signedIn = true;
        return { json: { status: 'signed_in' } };
      },
      'GET /v1/auth/me': () =>
        signedIn
          ? {
              json: me(
                ['platform.tenants.view', 'platform.impersonation.request'],
                ['Support Agent'],
              ),
            }
          : { status: 401, json: { error: { code: 'unauthenticated', message: 'Sign in' } } },
      'GET /v1/tenants': () => ({ json: tenants }),
    });

    await page.goto(`${ADMIN}/tenants`);
    await expect(page).toHaveURL(/\/sign-in\?returnTo=%2Ftenants/);
    await expectAccessible(page);
    await page.getByLabel('Work email').fill('agent@edusaas.test');
    await page.getByLabel('Password').fill('a long staff password');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByLabel('6-digit code from your authenticator app').fill('123456');
    await page.getByRole('button', { name: 'Verify' }).click();

    await expect(page).toHaveURL(`${ADMIN}/tenants`);
    await expect(page.getByRole('cell', { name: /Greenfield School/ })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Admin console' });
    await expect(nav.getByRole('link', { name: 'Impersonation' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Staff' })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Roles' })).toHaveCount(0);
    await expectAccessible(page);
  });

  test('staff without a second factor are sent to set one up', async ({ page }) => {
    await api(page, CONTROL, ADMIN, {
      'GET /v1/auth/me': () => ({
        json: {
          ...me([], ['Support Agent']),
          mfa: { satisfiedThisSession: false, methods: [], passkeys: [], recoveryCodesLeft: 0 },
        },
      }),
      'POST /v1/auth/mfa/totp/setup': () => ({
        json: {
          secret: 'JBSWY3DPEHPK3PXP',
          otpauthUrl: 'otpauth://totp/EduSaaS:agent?secret=JBSWY3DPEHPK3PXP&issuer=EduSaaS',
        },
      }),
    });
    await page.goto(`${ADMIN}/tenants`);
    await expect(page).toHaveURL(`${ADMIN}/enroll`);
    await expectAccessible(page);
  });
});
