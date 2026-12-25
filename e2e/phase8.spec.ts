import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 8 screens: the fee counter (a cash payment and a refund), a new fee structure,
 * concession approval, a parent paying online, defaulters and reminders, the trial
 * balance, payout approval, reconciliation and gateway settings.
 *
 * APIs are stood in for with page.route; the money rules themselves (allocation, the
 * ledger, both collection modes, reconciliation, the never-negative balance under
 * concurrent payouts, isolation) are in tests/integration/test/phase8.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000081';
const STUDENT = '00000000-0000-4000-8000-0000000008b1';
const GROUP = '00000000-0000-4000-8000-0000000008c1';
const HEAD_T = '00000000-0000-4000-8000-0000000008a1';
const HEAD_X = '00000000-0000-4000-8000-0000000008a2';
const STRUCTURE = '00000000-0000-4000-8000-0000000008d1';
const PAYMENT = '00000000-0000-4000-8000-0000000008e1';
const INVOICE1 = '00000000-0000-4000-8000-0000000008f1';
const INVOICE2 = '00000000-0000-4000-8000-0000000008f2';
const CHECKOUT = '00000000-0000-4000-8000-000000000891';
const RUN = '00000000-0000-4000-8000-000000000892';
const PAYOUT = '00000000-0000-4000-8000-000000000893';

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
    currency: 'INR',
    planKey: 'enterprise',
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

const ACCOUNTANT = {
  'fees.view': ['branch'],
  'fees.structure.manage': ['branch'],
  'fees.collect': ['branch'],
  'fees.concession.approve': ['branch'],
  'fees.refund': ['branch'],
  'fees.reports.view': ['branch'],
  'ledger.view': ['branch'],
  'expenses.manage': ['branch'],
  'payouts.create': ['branch'],
  'finance.export': ['branch'],
};
const DIRECTOR = {
  'ledger.view': ['tenant'],
  'payouts.approve': ['tenant'],
  'fees.view': ['tenant'],
  'fees.concession.approve': ['tenant'],
};
const PARENT = { 'fees.view': ['linked_children'], 'fees.pay': ['linked_children'] };

async function openTenant(page: Page) {
  await page.addInitScript(
    (tenant) => sessionStorage.setItem('eds.tenant', JSON.stringify(tenant)),
    {
      tenantId: TENANT_ID,
      name: 'Sunrise School',
      region: 'in',
      apiUrl: REGION,
    },
  );
}

const studentFees = (over: Record<string, unknown> = {}) => ({
  student: {
    id: STUDENT,
    name: 'Aarav Shah',
    admissionNo: 'A-101',
    groupName: 'Class 8 Section A',
    status: 'active',
  },
  currency: 'INR',
  today: '2026-12-24',
  totals: { outstandingMinor: 370000, overdueMinor: 370000, advanceMinor: 0 },
  invoices: [
    {
      id: INVOICE1,
      title: 'Term 1',
      dueOn: '2026-11-14',
      currency: 'INR',
      grossMinor: 350000,
      concessionMinor: 0,
      fineMinor: 20000,
      paidMinor: 0,
      outstandingMinor: 370000,
      status: 'open',
      overdue: true,
      cancelReason: null,
    },
    {
      id: INVOICE2,
      title: 'Term 2',
      dueOn: '2027-01-13',
      currency: 'INR',
      grossMinor: 350000,
      concessionMinor: 0,
      fineMinor: 0,
      paidMinor: 350000,
      outstandingMinor: 0,
      status: 'paid',
      overdue: false,
      cancelReason: null,
    },
  ],
  payments: [
    {
      id: PAYMENT,
      receiptNo: 'RCT/2026-27/000001',
      paidOn: '2026-12-20',
      amountMinor: 350000,
      method: 'upi',
      mode: 'bypass',
      source: 'webhook',
      reference: null,
      status: 'succeeded',
      refundedMinor: 0,
      advanceMinor: 0,
      online: true,
      refunds: [],
    },
  ],
  can: { collect: true, refund: true, manage: true, concession: true },
  ...over,
});

test.describe('the fee counter', () => {
  test('the Accountant records a cash payment and sees the receipt number', async ({ page }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      [`GET /v1/fees/students/${STUDENT}`]: () => ({ json: studentFees() }),
      'GET /v1/fees/heads': () => ({
        json: { heads: [{ id: HEAD_T, name: 'Tuition', archived: false }], canManage: true },
      }),
      [`POST /v1/fees/students/${STUDENT}/payments`]: (b) => {
        sent = b as Record<string, unknown>;
        return {
          status: 201,
          json: {
            paymentId: PAYMENT,
            receiptNo: 'RCT/2026-27/000002',
            advanceMinor: 0,
            duplicate: false,
          },
        };
      },
    });
    await page.goto(`${WEB}/fees/student?id=${STUDENT}`);
    await expect(page.getByRole('heading', { name: 'Aarav Shah' })).toBeVisible();
    await expect(page.getByText('Due now: ₹3,700.00')).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Amount', { exact: true }).first().fill('3,700');
    await page.getByLabel('Method').selectOption('cheque');
    const record = page.getByRole('button', { name: 'Record payment' });
    await expect(record).toBeDisabled(); // a cheque needs its number
    await page.getByLabel('Cheque number or transfer reference').fill('CHQ-118');
    await record.click();
    await expect(page.getByText('Payment recorded. Receipt RCT/2026-27/000002.')).toBeVisible();
    expect(sent).toMatchObject({ amountMinor: 370000, method: 'cheque', reference: 'CHQ-118' });
    expect(String((sent as unknown as { idempotencyKey: string }).idempotencyKey)).toMatch(/^pay-/);
  });

  test('a refund goes back through the gateway with a reason', async ({ page }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      [`GET /v1/fees/students/${STUDENT}`]: () => ({ json: studentFees() }),
      'GET /v1/fees/heads': () => ({ json: { heads: [], canManage: true } }),
      [`POST /v1/fees/payments/${PAYMENT}/refunds`]: (b) => {
        sent = b as Record<string, unknown>;
        return { status: 201, json: { id: 'r1', status: 'succeeded', amountMinor: 50000 } };
      },
    });
    await page.goto(`${WEB}/fees/student?id=${STUDENT}`);
    await page.getByRole('button', { name: 'Refund RCT/2026-27/000001' }).click();
    await expect(page.getByRole('heading', { name: 'Refund of RCT/2026-27/000001' })).toBeVisible();
    await expectAccessible(page);
    const refundCard = page
      .locator('section, div')
      .filter({ has: page.getByRole('heading', { name: 'Refund of RCT/2026-27/000001' }) })
      .last();
    await refundCard.getByLabel('Amount', { exact: true }).fill('500');
    await refundCard.getByLabel('Reason').fill('Transport not used in December');
    await page.getByRole('button', { name: 'Record refund' }).click();
    await expect(page.getByText('Refund recorded.')).toBeVisible();
    expect(sent).toMatchObject({
      amountMinor: 50000,
      method: 'gateway',
      reason: 'Transport not used in December',
    });
  });
});

test.describe('setup', () => {
  test('a structure with two instalments and a capped per-day fine', async ({ page }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      'GET /v1/fees/heads': () => ({
        json: {
          heads: [
            { id: HEAD_T, name: 'Tuition', archived: false },
            { id: HEAD_X, name: 'Transport', archived: false },
          ],
          canManage: true,
        },
      }),
      'GET /v1/fees/structures': () => ({
        json: { academicYear: { name: '2026-27' }, structures: [], canManage: true },
      }),
      'GET /v1/structure': () => ({
        json: {
          orgType: 'school',
          terminology: {},
          overrides: {},
          branches: [],
          departments: [],
          subjects: [],
          academicYears: [],
          groups: [
            {
              id: GROUP,
              branchId: 'b',
              parentId: null,
              departmentId: null,
              academicYearId: null,
              kind: 'class',
              name: 'Class 8',
              code: null,
              capacity: null,
              roomId: null,
              sortOrder: 0,
              archived: false,
              displayName: 'Class 8',
            },
          ],
        },
      }),
      'POST /v1/fees/structures': (b) => {
        sent = b as Record<string, unknown>;
        return { status: 201, json: { id: STRUCTURE } };
      },
      [`GET /v1/fees/structures/${STRUCTURE}`]: () => ({
        json: {
          id: STRUCTURE,
          name: 'Class 8 fees',
          groupName: 'Class 8',
          status: 'draft',
          appliedAt: null,
          invoices: 0,
          fine: null,
          instalments: [],
          canManage: true,
        },
      }),
    });
    await page.goto(`${WEB}/fees`);
    await expect(page.getByText('No fee structures for this year yet.')).toBeVisible();
    await expectAccessible(page);
    await page.getByLabel('Class', { exact: true }).selectOption(GROUP);
    await page.getByLabel('Structure name').fill('Class 8 fees');
    await page.getByLabel('Instalment name').fill('Term 1');
    await page.getByLabel('Due on').fill('2027-04-10');
    await page.getByLabel('Amount for Tuition').fill('3000');
    await page.getByLabel('Amount for Transport').fill('500');
    await page.getByRole('button', { name: 'Add another instalment' }).click();
    await page.getByLabel('Instalment name').nth(1).fill('Term 2');
    await page.getByLabel('Due on').nth(1).fill('2027-10-10');
    await page.getByLabel('Amount for Tuition').nth(1).fill('3000');
    await page.getByLabel('Late fine').selectOption('per_day');
    await page.getByLabel('Fine amount').fill('10');
    await page.getByLabel('Days of grace after the due date').fill('5');
    await page.getByLabel('Most the fine can reach (optional)').fill('200');
    await page.getByRole('button', { name: 'Create structure' }).click();
    await page.waitForURL(/\/fees\/structure\?id=/);
    expect(sent).toEqual({
      groupId: GROUP,
      name: 'Class 8 fees',
      fine: { kind: 'per_day', amountMinor: 1000, graceDays: 5, capMinor: 20000 },
      instalments: [
        {
          name: 'Term 1',
          dueOn: '2027-04-10',
          lines: [
            { headId: HEAD_T, amountMinor: 300000 },
            { headId: HEAD_X, amountMinor: 50000 },
          ],
        },
        { name: 'Term 2', dueOn: '2027-10-10', lines: [{ headId: HEAD_T, amountMinor: 300000 }] },
      ],
    });
  });

  test('a second person approves a proposed concession', async ({ page }) => {
    await openTenant(page);
    let decided: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(DIRECTOR) }),
      'GET /v1/fees/concession-types': () => ({
        json: {
          types: [
            {
              id: 't1',
              name: 'Sibling',
              kind: 'percent',
              value: 10,
              isScholarship: false,
              archived: false,
            },
          ],
          canManage: false,
        },
      }),
      'GET /v1/fees/concessions': () => ({
        json: {
          canPropose: false,
          concessions: [
            {
              id: 'c1',
              studentId: STUDENT,
              studentName: 'Diya Rao',
              groupName: 'Class 8 Section A',
              typeName: 'Sibling',
              kind: 'percent',
              value: 10,
              isScholarship: false,
              status: decided ? 'approved' : 'pending',
              reason: 'Elder sister in Class 10',
              canDecide: !decided,
              canRevoke: !!decided,
            },
          ],
        },
      }),
      'POST /v1/fees/concessions/c1/decision': (b) => {
        decided = b;
        return { status: 201, json: { id: 'c1', status: 'approved', invoicesChanged: 2 } };
      },
    });
    await page.goto(`${WEB}/fees/concessions`);
    await expect(page.getByText('Elder sister in Class 10')).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Approve Diya Rao' }).click();
    await expect(page.getByText('Concession approved.')).toBeVisible();
    expect(decided).toEqual({ decision: 'approve' });
  });

  test('gateway keys are typed as passwords and the webhook address is shown', async ({ page }) => {
    await openTenant(page);
    let sent: Record<string, unknown> | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      'GET /v1/fees/settings': () => ({
        json: {
          receiptPrefix: 'RCT',
          fyStartMonth: 4,
          remindersEnabled: true,
          reminderOffsets: [-3, 0, 7],
          reminderChannels: ['in_app', 'sms'],
          platformMode: false,
          simulatedGateway: false,
        },
      }),
      'GET /v1/fees/gateway-accounts': () => ({
        json: {
          platformMode: false,
          simulatedGateway: false,
          accounts: sent
            ? [
                {
                  id: 'g1',
                  provider: 'razorpay',
                  mode: 'own',
                  label: 'Main account',
                  keyId: 'rzp_live_x',
                  hasSecret: true,
                  hasWebhookSecret: true,
                  connectedAccountId: null,
                  status: 'active',
                  webhookUrl: `https://in.api.example/v1/fee-webhooks/${TENANT_ID}/g1`,
                },
              ]
            : [],
        },
      }),
      'POST /v1/fees/gateway-accounts': (b) => {
        sent = b as Record<string, unknown>;
        return { status: 201, json: { id: 'g1' } };
      },
    });
    await page.goto(`${WEB}/fees/settings`);
    await expect(page.getByLabel('Receipt prefix')).toHaveValue('RCT');
    await expectAccessible(page);
    await page.getByLabel('Name for this account').fill('Main account');
    await page.getByLabel('Key id').fill('rzp_live_x');
    await expect(page.getByLabel('Key secret')).toHaveAttribute('type', 'password');
    await page.getByLabel('Key secret').fill('s3cret');
    await page.getByLabel('Webhook secret').fill('whs3cret');
    await page.getByRole('button', { name: 'Connect account' }).click();
    await expect(page.getByText('Account connected.')).toBeVisible();
    await expect(page.getByText(`/v1/fee-webhooks/${TENANT_ID}/g1`)).toBeVisible();
    expect(sent).toEqual({
      provider: 'razorpay',
      mode: 'own',
      label: 'Main account',
      keyId: 'rzp_live_x',
      secret: 's3cret',
      webhookSecret: 'whs3cret',
    });
  });
});

test.describe('families', () => {
  test('a parent pays online and comes back to a receipt', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(PARENT) }),
      'GET /v1/fees/mine': () => ({
        json: { online: true, students: [studentFees({ can: { pay: true } })] },
      }),
      'POST /v1/fees/checkouts': () => ({
        status: 201,
        json: {
          checkoutId: CHECKOUT,
          url: `${WEB}/fees/mine?checkout=${CHECKOUT}`,
          amountMinor: 370000,
          currency: 'INR',
        },
      }),
      [`GET /v1/fees/checkouts/${CHECKOUT}`]: () => ({
        json: {
          id: CHECKOUT,
          status: 'paid',
          amountMinor: 370000,
          currency: 'INR',
          payment: { id: PAYMENT, receiptNo: 'RCT/2026-27/000003' },
        },
      }),
    });
    await page.goto(`${WEB}/fees/mine`);
    await expect(
      page.getByRole('heading', { name: 'Aarav Shah · Class 8 Section A' }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Waive fine|Refund|Cancel invoice/ }),
    ).toHaveCount(0);
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Pay online Aarav Shah' }).click();
    await expect(
      page.getByText('Thank you. Your payment was received. Receipt RCT/2026-27/000003.'),
    ).toBeVisible();
  });
});

test.describe('reports and finance', () => {
  test('defaulters are listed and reminded in one step', async ({ page }) => {
    await openTenant(page);
    let reminded: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      'GET /v1/fees/reports/collection': () => ({
        json: {
          currency: 'INR',
          totals: {
            collectedMinor: 0,
            refundedMinor: 0,
            bouncedMinor: 0,
            byMethod: {},
            byMode: {},
            byDay: {},
          },
          payments: [],
          refunds: [],
        },
      }),
      'GET /v1/fees/reports/defaulters': () => ({
        json: {
          currency: 'INR',
          canRemind: true,
          defaulters: [
            {
              studentId: STUDENT,
              studentName: 'Aarav Shah',
              groupName: 'Class 8 Section A',
              overdueMinor: 370000,
              invoices: 1,
              oldestDueOn: '2026-11-14',
              daysOverdue: 40,
              contact: 'Asha Shah 98xxxxxx10',
            },
          ],
        },
      }),
      'POST /v1/fees/reminders': (b) => {
        reminded = b;
        return { status: 201, json: { queued: 2 } };
      },
    });
    await page.goto(`${WEB}/fees/reports`);
    await page.getByLabel('Report').selectOption('defaulters');
    await expect(page.getByRole('link', { name: 'Aarav Shah' })).toBeVisible();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Send reminders to 1 family' }).click();
    await expect(page.getByText('2 reminders sent.')).toBeVisible();
    expect(reminded).toEqual({ studentIds: [STUDENT] });
  });

  test('the trial balance balances; finance outside the plan says so', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      'GET /v1/finance/trial-balance': () => ({
        json: {
          currency: 'INR',
          accounts: [
            {
              id: 'a1',
              key: 'cash',
              name: 'Cash in hand',
              type: 'asset',
              openingMinor: 0,
              debitMinor: 370000,
              creditMinor: 0,
              closingMinor: 370000,
            },
            {
              id: 'a2',
              key: 'receivable',
              name: 'Fees receivable',
              type: 'asset',
              openingMinor: 700000,
              debitMinor: 0,
              creditMinor: 370000,
              closingMinor: 330000,
            },
          ],
          totals: { debitMinor: 370000, creditMinor: 370000 },
        },
      }),
      'GET /v1/finance/platform-balance': () => ({
        json: { enabled: false, currency: 'INR', balanceMinor: 0 },
      }),
    });
    await page.goto(`${WEB}/finance`);
    await expect(page.getByRole('cell', { name: /Fees receivable/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Tally XML' })).toBeVisible();
    await expectAccessible(page);

    const other = await page.context().newPage();
    await openTenant(other);
    await api(other, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT, ['fees', 'students']) }),
    });
    await other.goto(`${WEB}/finance`);
    await expect(other.getByText('Finance is in the Enterprise plan.')).toBeVisible();
  });

  test('a Director approves a payout someone else requested', async ({ page }) => {
    await openTenant(page);
    let approved = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(DIRECTOR) }),
      'GET /v1/finance/payouts': () => ({
        json: {
          platformMode: false,
          balanceMinor: 0,
          purposes: ['salary', 'vendor', 'refund', 'other'],
          payouts: [
            {
              id: PAYOUT,
              purpose: 'vendor',
              payeeName: 'City Stationers',
              amountMinor: 250000,
              mode: 'bypass',
              status: approved ? 'paid' : 'pending_approval',
              failureReason: null,
              createdAt: '2026-12-23T10:00:00.000Z',
              mine: false,
              canDecide: !approved,
            },
          ],
        },
      }),
      'GET /v1/structure': () => ({
        json: {
          orgType: 'school',
          terminology: {},
          overrides: {},
          branches: [],
          departments: [],
          subjects: [],
          academicYears: [],
          groups: [],
        },
      }),
      [`POST /v1/finance/payouts/${PAYOUT}/approve`]: () => {
        approved = true;
        return { status: 201, json: { id: PAYOUT, status: 'paid' } };
      },
    });
    await page.goto(`${WEB}/finance/payouts`);
    await expect(page.getByText('Waiting for approval')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Request a payout' })).toHaveCount(0); // no payouts.create
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Approve City Stationers' }).click();
    await expect(page.getByText('Payout approved.')).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Paid' })).toBeVisible();
  });

  test('reconciliation lists what differs from the gateway', async ({ page }) => {
    await openTenant(page);
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(ACCOUNTANT) }),
      'GET /v1/finance/reconciliation': () => ({
        json: {
          accounts: [
            {
              id: 'g1',
              label: 'Main account',
              provider: 'razorpay',
              mode: 'own',
              status: 'active',
            },
          ],
          runs: [
            {
              id: RUN,
              accountId: 'g1',
              accountLabel: 'Main account',
              onDate: '2026-12-23',
              status: 'discrepancies',
              counts: { matched: 41, recovered: 1, amount_mismatch: 1 },
              error: null,
              finishedAt: '2026-12-24T00:10:00.000Z',
            },
          ],
        },
      }),
      [`GET /v1/finance/reconciliation/${RUN}`]: () => ({
        json: {
          id: RUN,
          items: [
            {
              id: 'i1',
              outcome: 'amount_mismatch',
              kind: 'payment',
              gatewayRef: 'pay_Q1',
              ourAmountMinor: 350000,
              gatewayAmountMinor: 349000,
              feeMinor: 0,
              taxMinor: 0,
              paymentId: PAYMENT,
              receiptNo: 'RCT/2026-27/000001',
              note: null,
            },
            {
              id: 'i2',
              outcome: 'recovered',
              kind: 'payment',
              gatewayRef: 'pay_Q2',
              ourAmountMinor: 10000,
              gatewayAmountMinor: 10000,
              feeMinor: 200,
              taxMinor: 0,
              paymentId: 'p2',
              receiptNo: 'RCT/2026-27/000004',
              note: null,
            },
          ],
        },
      }),
    });
    await page.goto(`${WEB}/finance/reconciliation`);
    await expect(page.getByText('Matched 41 · Recovered 1 · Amounts differ 1')).toBeVisible();
    await page.getByRole('button', { name: /Show details Main account/ }).click();
    await expect(page.getByRole('cell', { name: 'Amounts differ', exact: true })).toBeVisible();
    await expect(page.getByRole('cell', { name: '₹3,490.00' })).toBeVisible();
    await expectAccessible(page);
  });
});
