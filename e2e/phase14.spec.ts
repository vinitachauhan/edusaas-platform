import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, type Route, test } from '@playwright/test';

/**
 * Phase 14 screens: the canteen. The counter (finding a person, the allergy and diet
 * check, selling, and the offline queue), the family wallet (online top-up, pre-orders,
 * limits), the manager's items and menus, the office and the reports.
 *
 * APIs are stood in for with page.route; the rules (no overdraft under racing counters,
 * offline sync exactly once, the balance proof) are in tests/integration/test/phase14.test.ts.
 */

const WEB = 'http://localhost:3000';
const REGION = 'http://localhost:4000';
const TENANT_ID = '00000000-0000-4000-8000-000000000101';
const BRANCH = '00000000-0000-4000-8000-000000001401';
const CHILD = '00000000-0000-4000-8000-000000001402';
const WALLET = '00000000-0000-4000-8000-000000001403';
const THALI = '00000000-0000-4000-8000-000000001404';
const CHIKKI = '00000000-0000-4000-8000-000000001405';
const MENU = '00000000-0000-4000-8000-000000001406';
const SALE = '00000000-0000-4000-8000-000000001407';
const PREORDER = '00000000-0000-4000-8000-000000001408';
const CHECKOUT = '00000000-0000-4000-8000-000000001409';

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

type Reply = { status?: number; json?: unknown } | 'abort' | undefined;
type Handler = (body: unknown, route: Route) => Reply;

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
    if (res === 'abort') return route.abort('internetdisconnected');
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

const item = (id: string, name: string, priceMinor: number, extra: object = {}) => ({
  id,
  branchId: BRANCH,
  name,
  category: 'Meals',
  priceMinor,
  foodType: 'veg',
  contains: [],
  taxRateBp: 0,
  inventoryItemId: null,
  onHand: null,
  available: true,
  archived: false,
  ...extra,
});
const ITEMS = [
  item(THALI, 'Veg thali', 6000, { contains: ['milk', 'gluten'] }),
  item(CHIKKI, 'Peanut chikki', 1000, { category: 'Snacks', contains: ['peanut'] }),
];
const asha = {
  kind: 'student',
  id: CHILD,
  name: 'Asha Rao',
  code: 'A-101',
  branchId: BRANCH,
  allergies: ['peanut'],
  diets: ['veg'],
  photoUrl: null,
  wallet: {
    id: WALLET,
    branchId: BRANCH,
    studentId: CHILD,
    staffId: null,
    currency: 'INR',
    balanceMinor: 50000,
    dailyLimitMinor: null,
    blockedCategories: [],
    blockedItemIds: [],
    hasCard: false,
  },
  spentTodayMinor: 0,
  preorders: [{ id: PREORDER, slot: 'lunch', lines: ['1 x Veg thali'] }],
};
const counterPerms = {
  'canteen.sell': ['branch'],
  'canteen.view': ['branch'],
  'org.structure.view': ['branch'],
};

test.describe('the counter', () => {
  test('finds a student, stops an allergen, sells with a reason, and hands over a pre-order', async ({
    page,
  }) => {
    await openTenant(page);
    const sales: Record<string, unknown>[] = [];
    let collected = false;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(counterPerms) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/canteen/items': () => ({ json: { items: ITEMS } }),
      'GET /v1/canteen/settings': () => ({ json: { paymentMode: 'prepaid' } }),
      'GET /v1/canteen/counter/roster': () => ({ json: { at: '', people: [] } }),
      'GET /v1/canteen/counter/lookup': () => ({ json: { today: '2027-01-04', people: [asha] } }),
      'POST /v1/canteen/sales': (b) => {
        const body = b as Record<string, unknown>;
        sales.push(body);
        if (!body.overrideReason)
          return {
            status: 409,
            json: {
              error: {
                code: 'diet_conflict',
                message: 'This food clashes with allergies or diet',
                details: {
                  conflicts: [
                    {
                      kind: 'allergy',
                      code: 'peanut',
                      because: 'peanut',
                      itemId: CHIKKI,
                      item: 'Peanut chikki',
                    },
                  ],
                },
              },
            },
          };
        return {
          status: 201,
          json: { sale: { id: SALE }, balanceMinor: 49000, replayed: false, conflicts: [] },
        };
      },
      [`POST /v1/canteen/preorders/${PREORDER}/collect`]: () => {
        collected = true;
        return { json: { ok: true } };
      },
    });

    await page.goto(`${WEB}/canteen/counter`);
    await expect(page.getByRole('heading', { name: 'Canteen counter', level: 1 })).toBeVisible();
    await page.getByLabel('Card, admission or employee number, or name').fill('A-101');
    await page.getByRole('button', { name: 'Find', exact: true }).click();
    await expect(page.getByText('Allergic to: Peanut')).toBeVisible();
    await expect(page.getByText('Balance: ₹500.00')).toBeVisible();
    await expectAccessible(page);

    await page.getByRole('button', { name: 'Hand over to Asha Rao' }).click();
    await expect.poll(() => collected).toBe(true);

    await page.getByRole('button', { name: 'Peanut chikki ₹10.00' }).click();
    await page.getByRole('button', { name: 'Sell for ₹10.00' }).click();
    await expect(page.getByText('Peanut allergy: Peanut chikki')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sell anyway' })).toBeDisabled();
    await expectAccessible(page);
    await page.getByLabel('Reason to sell anyway').fill('Parent confirmed by phone');
    await page.getByRole('button', { name: 'Sell anyway' }).click();
    await expect(page.getByText('Sold for ₹10.00. Balance now ₹490.00.')).toBeVisible();
    expect(sales).toHaveLength(2);
    expect(sales[1]).toMatchObject({
      branchId: BRANCH,
      studentId: CHILD,
      payMethod: 'wallet',
      lines: [{ itemId: CHIKKI, quantity: 1 }],
      overrideReason: 'Parent confirmed by phone',
    });
  });

  test('keeps selling when the connection drops, and sends the queue once it is back', async ({
    page,
  }) => {
    await openTenant(page);
    let offline = true;
    let synced: { sales: Record<string, unknown>[] } | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(counterPerms) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/canteen/items': () => ({ json: { items: ITEMS } }),
      'GET /v1/canteen/settings': () => ({ json: { paymentMode: 'prepaid' } }),
      'GET /v1/canteen/counter/roster': () => ({
        json: {
          at: '',
          people: [
            {
              ...asha.wallet,
              name: 'Asha Rao',
              code: 'A-101',
              cardUid: null,
              allergies: ['peanut'],
              diets: ['veg'],
            },
          ],
        },
      }),
      'GET /v1/canteen/counter/lookup': () => (offline ? 'abort' : { json: { people: [asha] } }),
      'POST /v1/canteen/sales': () => 'abort',
      'POST /v1/canteen/sales/sync': (b) => {
        synced = b as { sales: Record<string, unknown>[] };
        return {
          json: {
            results: synced.sales.map((s) => ({
              idempotencyKey: s.idempotencyKey,
              ok: true,
              status: 'completed',
              replayed: false,
            })),
          },
        };
      },
    });

    await page.goto(`${WEB}/canteen/counter`);
    await expect(page.getByRole('button', { name: 'Veg thali ₹60.00' })).toBeVisible();
    // The roster kept on this device finds the student while offline.
    await page.getByLabel('Card, admission or employee number, or name').fill('A-101');
    await page.getByRole('button', { name: 'Find', exact: true }).click();
    await expect(page.getByText(/Offline: sales are kept on this device/)).toBeVisible();
    await expect(page.getByText('Allergic to: Peanut')).toBeVisible();
    await page.getByRole('button', { name: 'Veg thali ₹60.00' }).click();
    await page.getByRole('button', { name: 'Sell for ₹60.00' }).click();
    await expect(page.getByText('Saved offline: Asha Rao · ₹60.00')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Waiting to send (1)' })).toBeVisible();
    await expectAccessible(page);

    offline = false;
    await page.getByRole('button', { name: 'Send now' }).click();
    await expect(page.getByText('1 offline sale(s) recorded.')).toBeVisible();
    await expect(page.getByRole('heading', { name: /Waiting to send/ })).toHaveCount(0);
    expect(synced!.sales).toHaveLength(1);
    expect(synced!.sales[0]).toMatchObject({
      studentId: CHILD,
      payMethod: 'wallet',
      lines: [{ itemId: THALI, quantity: 1 }],
    });
    expect(synced!.sales[0]!.soldAt).toBeTruthy();
    expect(synced!.sales[0]).not.toHaveProperty('label');
  });
});

test.describe('families', () => {
  test('a parent sees the balance, tops up online, pre-orders lunch and sets a limit', async ({
    page,
  }) => {
    await openTenant(page);
    let checkout: unknown = null;
    let preorder: unknown = null;
    let controls: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'canteen.view': ['linked_children'],
          'canteen.order': ['linked_children'],
          'canteen.pay': ['linked_children'],
        }),
      }),
      'GET /v1/canteen/mine': () => ({
        json: {
          today: '2027-01-04',
          currency: 'INR',
          paymentMode: 'prepaid',
          onlineTopups: true,
          people: [
            {
              kind: 'student',
              id: CHILD,
              name: 'Asha Rao',
              branchId: BRANCH,
              allergies: ['peanut'],
              diets: ['veg'],
              canPay: true,
              canOrder: true,
              wallet: asha.wallet,
              spentTodayMinor: 6000,
              entries: [
                {
                  id: 'e1',
                  kind: 'topup',
                  amountMinor: 50000,
                  offline: false,
                  at: '2027-01-04T03:00:00.000Z',
                },
              ],
              purchases: [
                {
                  id: SALE,
                  counter: 'Counter 1',
                  studentId: CHILD,
                  staffId: null,
                  holder: null,
                  payMethod: 'wallet',
                  status: 'completed',
                  totalMinor: 6000,
                  taxMinor: 0,
                  currency: 'INR',
                  saleDate: '2027-01-04',
                  soldAt: '2027-01-04T07:00:00.000Z',
                  offline: false,
                  overridden: [],
                  lines: [{ name: 'Veg thali', quantity: 1, amountMinor: 6000 }],
                },
              ],
              preorders: [],
            },
          ],
        },
      }),
      'GET /v1/canteen/menus': () => ({
        json: {
          today: '2027-01-04',
          menus: [
            {
              id: MENU,
              branchId: BRANCH,
              date: '2027-01-05',
              slot: 'lunch',
              preorderCutoffAt: '2027-01-05T03:30:00.000Z',
              preorderOpen: true,
              closedAt: null,
              note: null,
              items: [{ ...ITEMS[0], maxPreorders: null, ordered: 3 }],
            },
          ],
        },
      }),
      'POST /v1/canteen/topups/checkout': (b) => {
        checkout = b;
        return {
          status: 201,
          json: {
            checkoutId: CHECKOUT,
            url: `${WEB}/canteen/mine?checkout=${CHECKOUT}`,
            amountMinor: 20000,
            currency: 'INR',
          },
        };
      },
      [`GET /v1/canteen/topups/checkout/${CHECKOUT}`]: () => ({
        json: {
          id: CHECKOUT,
          status: 'paid',
          amountMinor: 20000,
          currency: 'INR',
          topup: null,
          balanceMinor: 70000,
        },
      }),
      'POST /v1/canteen/preorders': (b) => {
        preorder = b;
        return {
          status: 201,
          json: { preorderId: PREORDER, saleId: SALE, replayed: false, balanceMinor: 44000 },
        };
      },
      'PUT /v1/canteen/wallets/controls': (b) => {
        controls = b;
        return { json: { wallet: asha.wallet } };
      },
    });

    await page.goto(`${WEB}/canteen/mine`);
    await expect(page.getByRole('heading', { name: 'Canteen wallet', level: 1 })).toBeVisible();
    await expect(page.getByText('Balance: ₹500.00')).toBeVisible();
    await expect(
      page.getByRole('heading', { name: 'Pre-order for Lunch on Jan 5, 2027' }),
    ).toBeVisible();
    await expectAccessible(page);

    await page.getByLabel('Quantity of Veg thali').fill('1');
    await page.getByRole('button', { name: 'Place pre-order' }).click();
    await expect(page.getByText('Pre-order placed.')).toBeVisible();
    expect(preorder).toMatchObject({
      menuId: MENU,
      studentId: CHILD,
      lines: [{ itemId: THALI, quantity: 1 }],
      payMethod: 'wallet',
    });

    await page.getByLabel('Daily limit (INR)').fill('150');
    await page.getByRole('checkbox', { name: 'Meals' }).check();
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByText('Limits saved.')).toBeVisible();
    expect(controls).toEqual({
      studentId: CHILD,
      dailyLimitMinor: 15000,
      blockedCategories: ['Meals'],
      blockedItemIds: [],
    });

    await page.getByLabel('Amount (INR)', { exact: true }).fill('200');
    await page.getByRole('button', { name: 'Top up online for Asha Rao' }).click();
    await expect(page.getByText('Top-up received. Balance now ₹700.00.')).toBeVisible();
    expect(checkout).toEqual({ studentId: CHILD, amountMinor: 20000 });
  });

  test('the student profile records allergies and diet', async ({ page }) => {
    await openTenant(page);
    let saved: Record<string, unknown> | null = null;
    const record = {
      id: CHILD,
      fullName: 'Asha Rao',
      admissionNo: 'A-101',
      rollNo: null,
      branchId: BRANCH,
      groupId: 'g1',
      group: 'Class 5 A',
      status: 'active',
      dateOfBirth: null,
      gender: null,
      admittedOn: null,
      email: null,
      phone: null,
      address: null,
      bloodGroup: null,
      medicalNotes: null,
      allergies: [],
      diets: [],
      leftOn: null,
      leavingReason: null,
      hasAccount: false,
      guardians: [],
      siblings: [],
      enrolments: [],
      documents: [],
      certificates: [],
      can: { manage: true, guardians: false, issue: false, invite: false, consent: false },
    };
    await api(page, {
      'GET /v1/tenant': () => ({
        json: tenantView({
          'students.view': ['tenant'],
          'students.manage': ['tenant'],
          'org.structure.view': ['tenant'],
        }),
      }),
      'GET /v1/structure': () => ({ json: structure }),
      [`GET /v1/students/${CHILD}`]: () => ({ json: saved ? { ...record, ...saved } : record }),
      [`PATCH /v1/students/${CHILD}`]: (b) => {
        saved = b as Record<string, unknown>;
        return { json: { ok: true } };
      },
    });
    await page.goto(`${WEB}/students/view?id=${CHILD}`);
    await expect(page.getByRole('heading', { name: 'Asha Rao', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page
      .getByRole('group', { name: 'Food allergies' })
      .getByRole('checkbox', { name: 'Peanut' })
      .check();
    await page.getByRole('group', { name: 'Diet' }).getByRole('checkbox', { name: 'Jain' }).check();
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => saved).toMatchObject({ allergies: ['peanut'], diets: ['jain'] });
  });
});

test.describe('running the canteen', () => {
  const managerPerms = {
    'canteen.view': ['tenant'],
    'canteen.manage': ['tenant'],
    'canteen.sell': ['tenant'],
    'canteen.collect': ['tenant'],
    'canteen.refund': ['tenant'],
    'canteen.reports': ['tenant'],
    'org.structure.view': ['tenant'],
  };

  test('a manager adds an item with what it contains and sets tomorrow’s menu', async ({
    page,
  }) => {
    await openTenant(page);
    let added: unknown = null;
    let menu: { items: { itemId: string }[] } | null = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(managerPerms) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/canteen/items': () => ({ json: { items: ITEMS } }),
      'GET /v1/canteen/menus': () => ({ json: { today: '2027-01-04', menus: [] } }),
      'GET /v1/canteen/settings': () => ({
        json: {
          paymentMode: 'prepaid',
          offlineAllowanceMinor: 10000,
          lowBalanceMinor: 0,
          uncollected: 'charge',
          purchaseAlerts: false,
        },
      }),
      'POST /v1/canteen/items': (b) => {
        added = b;
        return { status: 201, json: { item: ITEMS[0] } };
      },
      'PUT /v1/canteen/menus': (b) => {
        menu = b as typeof menu;
        return { json: { menuId: MENU } };
      },
    });
    await page.goto(`${WEB}/canteen`);
    await expect(page.getByRole('heading', { name: 'Canteen', level: 1 })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Peanut chikki', exact: true })).toBeVisible();
    await expectAccessible(page);

    const form = page
      .locator('form')
      .filter({ has: page.getByRole('button', { name: 'Add item' }) });
    await form.getByLabel('Item', { exact: true }).fill('Egg roll');
    await form.getByLabel('Category', { exact: true }).fill('Snacks');
    await form.getByLabel('Price (INR)').fill('35');
    await form.getByLabel('Food type').selectOption('egg');
    await form.getByRole('checkbox', { name: 'Egg' }).check();
    await form.getByRole('checkbox', { name: 'Gluten' }).check();
    await form.getByRole('button', { name: 'Add item' }).click();
    await expect(page.getByText('Item added.')).toBeVisible();
    expect(added).toEqual({
      branchId: BRANCH,
      name: 'Egg roll',
      category: 'Snacks',
      priceMinor: 3500,
      foodType: 'egg',
      contains: ['egg', 'gluten'],
      taxRateBp: 0,
    });

    await page
      .getByRole('group', { name: 'On the menu' })
      .getByRole('checkbox', { name: /Veg thali/ })
      .check();
    await page.getByRole('button', { name: 'Save menu' }).click();
    await expect(page.getByText('Menu saved.')).toBeVisible();
    expect(menu!.items).toEqual([{ itemId: THALI }]);
  });

  test('the office takes a top-up, and the reports show the balance check', async ({ page }) => {
    await openTenant(page);
    let topup: unknown = null;
    await api(page, {
      'GET /v1/tenant': () => ({ json: tenantView(managerPerms) }),
      'GET /v1/structure': () => ({ json: structure }),
      'GET /v1/canteen/wallets': () => ({
        json: { wallets: [{ ...asha.wallet, name: 'Asha Rao', code: 'A-101', unpaidSales: 0 }] },
      }),
      'GET /v1/canteen/sales': () => ({ json: { date: '2027-01-04', sales: [] } }),
      'POST /v1/canteen/topups': (b) => {
        topup = b;
        return {
          status: 201,
          json: {
            topup: { id: 't1', receiptNo: 'RCT/2026-27/000042', amountMinor: 30000, method: 'upi' },
            replayed: false,
            balanceMinor: 80000,
          },
        };
      },
      'GET /v1/canteen/reports/summary': () => ({
        json: {
          from: '2027-01-04',
          to: '2027-01-04',
          currency: 'INR',
          sales: [
            {
              payMethod: 'wallet',
              status: 'completed',
              count: 42,
              totalMinor: 252000,
              taxMinor: 0,
            },
          ],
          topItems: [{ itemId: THALI, name: 'Veg thali', quantity: 30, amountMinor: 180000 }],
          topups: [{ method: 'cash', count: 5, totalMinor: 250000 }],
          wallets: { count: 120, balanceMinor: 900000, negative: 2 },
          unpaid: { count: 1, totalMinor: 3000 },
          dietOverrides: 1,
        },
      }),
      'GET /v1/canteen/reports/balance-check': () => ({
        json: {
          checks: [
            {
              checkedOn: '2027-01-03',
              currency: 'INR',
              walletsMinor: 900000,
              entriesMinor: 900000,
              ledgerMinor: 900000,
              balanced: true,
            },
          ],
        },
      }),
    });
    await page.goto(`${WEB}/canteen/office`);
    await expect(page.getByRole('heading', { name: 'Canteen office', level: 1 })).toBeVisible();
    await page.getByRole('button', { name: 'Open Asha Rao' }).click();
    await page.getByLabel('Amount (INR)', { exact: true }).fill('300');
    await page.getByLabel('Method').first().selectOption('upi');
    await expectAccessible(page);
    await page.getByRole('button', { name: 'Record top-up' }).click();
    await expect(
      page.getByText('Top-up recorded, receipt RCT/2026-27/000042. Balance now ₹800.00.'),
    ).toBeVisible();
    expect(topup).toMatchObject({ studentId: CHILD, amountMinor: 30000, method: 'upi' });

    await page.goto(`${WEB}/canteen/reports`);
    await expect(page.getByRole('heading', { name: 'Canteen reports', level: 1 })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Veg thali' })).toBeVisible();
    await expect(page.getByRole('cell', { name: 'Agree' })).toBeVisible();
    await expectAccessible(page);
  });
});
