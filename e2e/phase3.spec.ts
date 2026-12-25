import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 3 screens: self-serve signup into a trial, the owner's billing page (quote with
 * GST and a locked exchange rate, a read-only account paying what is due), and the Admin
 * console's billing navigation and revenue analytics.
 *
 * The APIs are stood in for with page.route, so these run without databases; the
 * billing rules themselves (GST, proration, dunning, read_only → active) are covered by
 * tests/integration/test/phase3.test.ts.
 */

const WEB = 'http://localhost:3000';
const ADMIN = 'http://localhost:3001';
const EDGE = 'http://localhost:4100';
const REGION_IN = 'http://localhost:4000';
const CONTROL = 'http://localhost:4400';
const TENANT_ID = '00000000-0000-4000-8000-000000000031';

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

const DAY = 86_400_000;
const inDays = (n: number) => new Date(Date.now() + n * DAY).toISOString();

const starter = {
  key: 'starter',
  name: 'Starter',
  description: 'For tuition academies and small institutes.',
  limits: { students: 500, staff: 10, branches: 1 },
  features: [],
  modules: [],
  minBilledStudents: 25,
  prices: [
    { cycle: 'monthly', slabMin: 0, slabMax: 100, unitMinor: '12500' },
    { cycle: 'annual', slabMin: 0, slabMax: 100, unitMinor: '125000' },
  ],
};

/** GET /v1/billing for an India tenant. */
const overview = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT_ID,
  state: 'trialing',
  planKey: 'starter',
  planName: 'Starter',
  cycle: 'monthly',
  limits: starter.limits,
  trialEndsAt: inDays(21),
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  pending: null,
  complimentary: null,
  coupon: null,
  currency: 'INR',
  recurringMinor: null,
  billedStudents: null,
  upgradeRequired: false,
  usage: { activeStudents: 12, staff: 2, branches: 1, takenAt: new Date().toISOString() },
  overPlanCap: false,
  paymentMethod: null,
  openInvoice: null,
  account: {
    legalName: 'Sunrise Tuition',
    addressLine1: null,
    addressLine2: null,
    city: null,
    stateCode: '27',
    postalCode: null,
    gstin: null,
    billingEmail: null,
    billingPhone: null,
    country: 'IN',
  },
  gateway: 'razorpay',
  taxRegime: 'gst_in',
  rate: { rate: '83.25000000', date: '2026-12-23' },
  plans: [starter],
  ...over,
});

const tenantView = (state: string) => ({
  tenant: {
    id: TENANT_ID,
    name: 'Sunrise Tuition',
    orgType: 'tuition',
    subscriptionState: state,
    country: 'IN',
    planKey: 'starter',
    planFeatures: [],
    limits: starter.limits,
    trialEndsAt: inDays(5),
    upgradeRequired: false,
  },
  permissions: { 'tenant.billing.manage': ['organisation'] },
  features: {},
  impersonation: null,
});

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    { tenantId: TENANT_ID, name: 'Sunrise Tuition', region: 'in', apiUrl: REGION_IN },
  );
}

test.describe('signup', () => {
  test('details, a one-time code, then the billing page in a 21-day trial', async ({ page }) => {
    let started: unknown;
    let completed: { organisation?: { subdomain?: string; timezone?: string } } | undefined;
    await api(page, EDGE, WEB, {
      'POST /v1/signup/start': (b) => {
        started = b;
        return { json: { signupId: 'signup-1' } };
      },
      'POST /v1/signup/complete': (b) => {
        completed = b as typeof completed;
        return {
          json: {
            status: 'signed_in',
            regions: ['in'],
            tenant: { id: TENANT_ID, subdomain: 'sunrise', region: 'in', apiUrl: REGION_IN },
          },
        };
      },
      'POST /v1/assertions': () => ({
        json: { region: 'in', assertion: 'signed.assertion', apiUrl: REGION_IN },
      }),
    });
    await api(page, REGION_IN, WEB, {
      'POST /v1/auth/session': () => ({ json: { ok: true } }),
      'GET /v1/billing': () => ({ json: overview() }),
      'GET /v1/billing/invoices': () => ({ json: [] }),
    });

    await page.goto(`${WEB}/signup`);
    await expect(page.getByRole('heading', { name: 'Start your free trial' })).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Name of your school or institute').fill('Sunrise Tuition');
    await page.getByLabel('Type of organisation').selectOption('tuition');
    await page.getByLabel('Your full name').fill('Meera Rao');
    await page.getByLabel('Email or mobile number').fill('owner@sunrise.test');
    await page.getByRole('button', { name: 'Send code' }).click();
    expect(started).toEqual({ identifier: 'owner@sunrise.test', country: 'IN' });

    await expect(page.getByText(/We sent a 6-digit code to owner@sunrise\.test/)).toBeVisible();
    await page.getByLabel('One-time code').fill('123456');
    await page.getByRole('button', { name: 'Create my account' }).click();

    await expect(page).toHaveURL(`${WEB}/billing?welcome=1`);
    // The web address is suggested from the name, and India uses its own time zone.
    expect(completed?.organisation?.subdomain).toBe('sunrise-tuition');
    expect(completed?.organisation?.timezone).toBe('Asia/Kolkata');
    await expect(
      page.getByText('Your account is ready and your free trial has started.', { exact: false }),
    ).toBeVisible();
    await expect(page.getByText(/Your trial ends on/)).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('billing page', () => {
  test('a quote shows GST and the locked exchange rate, then goes to checkout', async ({
    page,
  }) => {
    await openTenant(page);
    let quoted: unknown;
    let accepted: { methodHint?: string; returnUrl?: string } | undefined;
    await api(page, REGION_IN, WEB, {
      'GET /v1/billing': () => ({ json: overview() }),
      'GET /v1/billing/invoices': () => ({ json: [] }),
      'POST /v1/billing/quotes': (b) => {
        quoted = b;
        return {
          json: {
            id: 'quote-1',
            purpose: 'purchase',
            planName: 'Starter',
            cycle: 'monthly',
            students: 25,
            currency: 'INR',
            fxRate: '83.25000000',
            fxRateDate: '2026-12-23',
            lines: [
              {
                kind: 'plan',
                description: 'Starter, monthly: 25 students',
                quantity: 25,
                unitMinor: '12500',
                amountMinor: '312500',
              },
            ],
            taxes: [
              { label: 'CGST 9%', amountMinor: '28125' },
              { label: 'SGST 9%', amountMinor: '28125' },
            ],
            subtotalMinor: '312500',
            taxMinor: '56250',
            totalMinor: '368750',
            expiresAt: inDays(1),
          },
        };
      },
      'POST /v1/billing/quotes/quote-1/accept': (b) => {
        accepted = b as typeof accepted;
        return { json: { status: 'checkout', url: `${WEB}/billing?checkout=success` } };
      },
    });

    await page.goto(`${WEB}/billing`);
    await expect(page.getByRole('heading', { name: 'Starter', exact: true })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Buy Starter' }).click();
    expect(quoted).toEqual({ planKey: 'starter', cycle: 'monthly' });

    await expect(page.getByText('CGST 9%')).toBeVisible();
    await expect(page.getByText('SGST 9%')).toBeVisible();
    await expect(page.getByText(/1 USD = 83\.25000000 INR/)).toBeVisible();
    await expect(page.getByText('₹3,687.50')).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(`${WEB}/billing?checkout=success`);
    expect(accepted?.returnUrl).toBe(`${WEB}/billing`);
    expect(accepted?.methodHint).toBe('upi');
    await expect(page.getByText('Payment received. Thank you.', { exact: false })).toBeVisible();
  });

  test('a read-only account says its data is safe and pays what is due', async ({ page }) => {
    await openTenant(page);
    await api(page, REGION_IN, WEB, {
      'GET /v1/billing': () => ({
        json: overview({
          state: 'read_only',
          trialEndsAt: null,
          currentPeriodStart: inDays(-40),
          currentPeriodEnd: inDays(-10),
          recurringMinor: '368750',
          billedStudents: 25,
          paymentMethod: { kind: 'upi', label: 'UPI AutoPay (meera@okbank)' },
          openInvoice: {
            id: 'inv-1',
            number: 'EDS/2627/000002',
            amountDueMinor: '368750',
            dueAt: inDays(-10),
            kind: 'renewal',
          },
        }),
      }),
      'GET /v1/billing/invoices': () => ({ json: [] }),
      'POST /v1/billing/invoices/inv-1/pay': () => ({
        json: { url: `${WEB}/billing?checkout=success` },
      }),
    });

    await page.goto(`${WEB}/billing`);
    await expect(
      page.getByText(/Your account is read-only because payment is overdue/),
    ).toBeVisible();
    await expect(page.getByText(/₹3,687\.50 is due for invoice EDS\/2627\/000002/)).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Pay now' }).click();
    await expect(page).toHaveURL(`${WEB}/billing?checkout=success`);
  });

  test('home shows the trial countdown with a link for the owner', async ({ page }) => {
    await openTenant(page);
    await api(page, REGION_IN, WEB, {
      'GET /v1/tenant': () => ({ json: tenantView('trialing') }),
    });
    await page.goto(`${WEB}/home`);
    await expect(page.getByText('Your trial ends in 5 days.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to billing' })).toBeVisible();
    await expectAccessible(page);
  });
});

test.describe('admin console billing', () => {
  const me = (permissions: string[]) => ({
    id: '00000000-0000-4000-8000-0000000000bb',
    email: 'finance@edusaas.test',
    displayName: 'Ravi',
    status: 'active',
    roles: [{ id: 'r0', name: 'Finance', templateKey: 'finance' }],
    permissions,
    mfa: { satisfiedThisSession: true, methods: ['totp'], passkeys: [], recoveryCodesLeft: 10 },
    environment: 'local',
  });
  const both = (usd: number, inr: number | null) => ({
    usdMinor: String(usd),
    inrMinor: inr === null ? null : String(inr),
  });

  test('finance staff see billing screens, and analytics in USD with INR alongside', async ({
    page,
  }) => {
    let asked: URLSearchParams | undefined;
    await api(page, CONTROL, ADMIN, {
      'GET /v1/auth/me': () => ({
        json: me(['platform.billing.view', 'platform.billing.reports', 'platform.analytics.view']),
      }),
      'GET /v1/billing/analytics': (_b, route) => {
        asked = new URL(route.request().url()).searchParams;
        return {
          json: {
            from: asked.get('from'),
            to: asked.get('to'),
            inrRate: '83.25000000',
            mrr: both(15000, 1248750),
            arr: both(180000, 14985000),
            mrrByPlan: { starter: both(15000, 1248750) },
            subscriptions: { trialing: 3, active: 2, read_only: 1 },
            payingTenants: 2,
            churn: { tenants: 0, rate: 0 },
            trialConversion: { started: 3, converted: 2, rate: 2 / 3 },
            failedPayments: { count: 1, ...both(4430, 368800), pastDueNow: 0 },
            revenue: {
              total: both(30030, 2499998),
              byPlan: { starter: both(30030, 2499998) },
              byOrgType: { school: both(30030, 2499998) },
            },
          },
        };
      },
    });

    await page.goto(`${ADMIN}/analytics`);
    await expect(page.getByRole('heading', { name: 'Revenue analytics' })).toBeVisible();
    const nav = page.getByRole('navigation', { name: 'Admin console' });
    await expect(nav.getByRole('link', { name: 'Billing' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Analytics' })).toBeVisible();
    // Billing viewers may read coupons; staff management is not theirs.
    await expect(nav.getByRole('link', { name: 'Coupons' })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Staff' })).toHaveCount(0);

    const headline = page.getByRole('region', { name: 'Headline figures' });
    await expect(headline.getByText('$150.00')).toBeVisible();
    await expect(headline.getByText('₹12,487.50')).toBeVisible();
    await expect(headline.getByText('66.7%')).toBeVisible();
    await expect(page.getByText('INR figures use 1 USD = 83.25000000 INR.')).toBeVisible();
    expect(asked?.get('from')).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await expectAccessible(page);
  });
});
