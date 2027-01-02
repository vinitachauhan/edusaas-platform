import { performance } from 'node:perf_hooks';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TenantTrx } from '../../../apps/api/src/tenancy/tenant-db.service';
import { CanteenClockService } from '../../../apps/api/src/canteen/canteen-clock.service';
import { TenantResolver } from '../../../apps/api/src/tenancy/tenant-resolver.service';
import {
  api,
  mfaSession,
  otpLogin,
  regionSession,
  type SchoolFixture,
  seedSchool,
  startWorld,
  type World,
} from '../src/harness';

type Client = ReturnType<typeof api>;

const TZ = 'Asia/Kolkata';
const DAY = 86_400_000;
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const key = () => `k-${randomUUID()}`;
/** The plan's exit criterion: a counter sale answers in under a second at p95. */
const SALE_P95_MS = 1000;

/**
 * Phase 14 (ADR 0016): the canteen. Items and menus, wallets topped up at the office or
 * online, counter sales with the allergy and diet check, parents' controls, offline
 * sales synced exactly once, pre-orders, postpaid billing, refunds, and the proof that
 * wallets, their entries and the ledger agree.
 */
describe('Phase 14: canteen', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let cashier: Client; // canteen staff, main branch
  let parent: Client; // the child's mother
  const today = todayIn(TZ);
  const ids = {} as Record<string, string>;

  const region = () => world.regions.in;
  const sys = <T>(fn: (trx: TenantTrx) => Promise<T>) => region().asSystem(school.tenantId, fn);
  const pay = (checkoutId: string, body: object) =>
    request(region().url)
      .post(`/v1/simulated-fee-gateway/${school.tenantId}/${checkoutId}`)
      .set('accept', 'application/json')
      .send(body);

  const balanceOf = async (accountKey: string) => {
    const rows = await sys((trx) =>
      trx
        .selectFrom('app.ledger_posting as p')
        .innerJoin('app.ledger_account as a', 'a.id', 'p.account_id')
        .select((eb) => eb.fn.sum<string>('p.amount_minor').as('amount'))
        .where('a.key', '=', accountKey)
        .execute(),
    );
    return Number(rows[0]?.amount ?? 0);
  };
  const wallet = async (studentId: string) =>
    (await owner.get(`/v1/canteen/wallets/for?studentId=${studentId}`).expect(200)).body;
  const sale = (c: Client, body: Record<string, unknown>) =>
    c.post('/v1/canteen/sales').send({
      branchId: school.mainBranch,
      idempotencyKey: key(),
      ...body,
    });

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(region(), 'p14school', 'owner@p14school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    // The child: an admission number for the counter, a peanut allergy and a veg diet.
    await owner
      .patch(`/v1/students/${school.child}`, {
        admissionNo: 'A-101',
        allergies: ['peanut'],
        diets: ['veg'],
      })
      .expect(200);
    await owner.patch(`/v1/students/${school.classmate}`, { admissionNo: 'A-102' }).expect(200);
    ids.rakesh = (
      await owner
        .post('/v1/staff', {
          fullName: 'Rakesh Pal',
          email: 'rakesh@p14school.test',
          branchId: school.mainBranch,
          subjectIds: [],
        })
        .expect(201)
    ).body.id;
    await owner
      .post(`/v1/staff/${ids.rakesh}/invite`, {
        roleId: school.roleIds.canteen_staff,
        scope: { type: 'branch', branchId: school.mainBranch },
        identifier: 'rakesh@p14school.test',
      })
      .expect(201);
    cashier = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'rakesh@p14school.test'), 'in'),
      school.tenantId,
    );
    await owner
      .post(`/v1/students/${school.child}/guardians`, {
        guardian: { fullName: 'Asha Rao', email: 'asha@p14school.test' },
        relationship: 'mother',
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${school.child}`).expect(200);
    const g = (s.body.guardians as { id: string; fullName: string }[]).find(
      (x) => x.fullName === 'Asha Rao',
    )!;
    await owner
      .post(`/v1/guardians/${g.id}/invite`, { identifier: 'asha@p14school.test' })
      .expect(201);
    parent = api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, 'asha@p14school.test'), 'in'),
      school.tenantId,
    );
  }, 120_000);
  afterAll(async () => {
    await world?.close();
  });

  describe('roles and plan', () => {
    it('new schools get the canteen staff role', () => {
      expect(school.roleIds.canteen_staff).toBeTruthy();
    });

    it('the canteen is an Enterprise module', async () => {
      const resolver = region().app.get(TenantResolver);
      await sys((trx) =>
        trx
          .updateTable('app.tenant')
          .set({ enabled_modules: ['core', 'people', 'attendance', 'fees'] })
          .execute(),
      );
      resolver.invalidate(school.tenantId);
      try {
        expect((await owner.get('/v1/canteen/items').expect(403)).body.error.code).toBe(
          'module_not_in_plan',
        );
      } finally {
        await sys((trx) => trx.updateTable('app.tenant').set({ enabled_modules: null }).execute());
        resolver.invalidate(school.tenantId);
      }
    });

    it('allergies and diets are checked against the lists', async () => {
      await owner.patch(`/v1/students/${school.child}`, { allergies: ['chocolate'] }).expect(400);
      const s = await owner.get(`/v1/students/${school.child}`).expect(200);
      expect(s.body.allergies).toEqual(['peanut']);
      expect(s.body.diets).toEqual(['veg']);
    });
  });

  describe('setup', () => {
    it('adds items, a packaged item on stock, and the settings', async () => {
      const add = async (body: Record<string, unknown>) =>
        (
          await owner
            .post('/v1/canteen/items', { branchId: school.mainBranch, ...body })
            .expect(201)
        ).body.item.id as string;
      ids.thali = await add({
        name: 'Veg thali',
        category: 'Meals',
        priceMinor: 60_00,
        foodType: 'veg',
        contains: ['milk', 'gluten'],
      });
      ids.chikki = await add({
        name: 'Peanut chikki',
        category: 'Snacks',
        priceMinor: 10_00,
        foodType: 'veg',
        contains: ['peanut'],
      });
      ids.omelette = await add({
        name: 'Omelette',
        category: 'Snacks',
        priceMinor: 30_00,
        foodType: 'egg',
        contains: ['egg'],
      });
      ids.samosa = await add({
        name: 'Samosa',
        category: 'Snacks',
        priceMinor: 10_00,
        foodType: 'veg',
        contains: ['gluten'],
      });
      ids.cola = await add({
        name: 'Cola',
        category: 'Drinks',
        priceMinor: 25_00,
        foodType: 'veg',
        taxRateBp: 1200,
      });
      await owner
        .post('/v1/canteen/items', {
          branchId: school.mainBranch,
          name: 'samosa',
          category: 'Snacks',
          priceMinor: 1,
          foodType: 'veg',
        })
        .expect(201); // names are case-sensitive: a different item
      expect(
        (
          await owner
            .post('/v1/canteen/items', {
              branchId: school.mainBranch,
              name: 'Samosa',
              category: 'Snacks',
              priceMinor: 1,
              foodType: 'veg',
            })
            .expect(409)
        ).body.error.code,
      ).toBe('item_exists');

      const stock = await owner
        .post('/v1/inventory/items', {
          branchId: school.mainBranch,
          name: 'Juice box',
          kind: 'consumable',
          unit: 'box',
        })
        .expect(201);
      ids.stockJuice = stock.body.item.id;
      await owner
        .post('/v1/inventory/purchases', {
          branchId: school.mainBranch,
          supplier: 'Fresh Co',
          purchasedOn: today,
          paidFrom: 'bank',
          lines: [{ itemId: ids.stockJuice, quantity: 3, unitCostMinor: 12_00 }],
        })
        .expect(201);
      ids.juice = await add({
        name: 'Juice',
        category: 'Drinks',
        priceMinor: 20_00,
        foodType: 'veg',
        inventoryItemId: ids.stockJuice,
      });

      const s = await owner.get('/v1/canteen/settings').expect(200);
      expect(s.body).toMatchObject({ paymentMode: 'prepaid', offlineAllowanceMinor: 100_00 });
      await owner
        .put('/v1/canteen/settings', {
          paymentMode: 'prepaid',
          offlineAllowanceMinor: 50_00,
          lowBalanceMinor: 20_00,
          uncollected: 'charge',
          purchaseAlerts: true,
        })
        .expect(200);
      // Canteen staff sell; they do not run the canteen.
      await cashier
        .post('/v1/canteen/items', {
          branchId: school.mainBranch,
          name: 'X',
          category: 'Y',
          priceMinor: 1,
          foodType: 'veg',
        })
        .expect(403);
    });
  });

  describe('wallets and top-ups', () => {
    it('takes a cash top-up at the office once, posts it, and tells the parent', async () => {
      const k = key();
      const t = await owner
        .post('/v1/canteen/topups', {
          studentId: school.child,
          amountMinor: 500_00,
          method: 'cash',
          idempotencyKey: k,
        })
        .expect(201);
      expect(t.body.balanceMinor).toBe(500_00);
      expect(t.body.topup.receiptNo).toMatch(/^RCT\//);
      const again = await owner
        .post('/v1/canteen/topups', {
          studentId: school.child,
          amountMinor: 500_00,
          method: 'cash',
          idempotencyKey: k,
        })
        .expect(201);
      expect(again.body.replayed).toBe(true);
      expect(again.body.balanceMinor).toBe(500_00);
      expect(await balanceOf('canteen_wallets')).toBe(-500_00);
      expect(await balanceOf('cash')).toBe(500_00);
      const notes = await sys((trx) =>
        trx
          .selectFrom('app.notification')
          .select('params')
          .where('kind', '=', 'canteen_topup')
          .where('channel', '=', 'in_app')
          .execute(),
      );
      expect(notes.length).toBe(1);
      // The counter does not take money; the parent cannot record a top-up.
      await cashier
        .post('/v1/canteen/topups', {
          studentId: school.child,
          amountMinor: 1,
          method: 'cash',
          idempotencyKey: key(),
        })
        .expect(403);
      await parent
        .post('/v1/canteen/topups', {
          studentId: school.child,
          amountMinor: 1,
          method: 'cash',
          idempotencyKey: key(),
        })
        .expect(403);
    });

    it('a parent sees only their own child, and tops up online on the own gateway', async () => {
      const mine = await parent.get('/v1/canteen/mine').expect(200);
      expect(mine.body.people.map((p: { id: string }) => p.id)).toEqual([school.child]);
      expect(mine.body.people[0].wallet.balanceMinor).toBe(500_00);
      expect(mine.body.onlineTopups).toBe(false);
      await parent.get(`/v1/canteen/wallets/for?studentId=${school.classmate}`).expect(403);
      expect(
        (
          await parent
            .post('/v1/canteen/topups/checkout', { studentId: school.child, amountMinor: 200_00 })
            .expect(409)
        ).body.error.code,
      ).toBe('no_gateway');

      ids.account = (
        await owner
          .post('/v1/fees/gateway-accounts', { provider: 'simulated', label: 'Simulated' })
          .expect(201)
      ).body.id;
      await parent
        .post('/v1/canteen/topups/checkout', { studentId: school.classmate, amountMinor: 200_00 })
        .expect(403);
      const c = await parent
        .post('/v1/canteen/topups/checkout', { studentId: school.child, amountMinor: 200_00 })
        .expect(201);
      await pay(c.body.checkoutId, { outcome: 'succeed', method: 'upi' }).expect(200);
      const st = await parent.get(`/v1/canteen/topups/checkout/${c.body.checkoutId}`).expect(200);
      expect(st.body.status).toBe('paid');
      expect(st.body.balanceMinor).toBe(700_00);
      expect(st.body.topup.receiptNo).toBeTruthy();
      // A fee checkout lookup never shows a canteen checkout.
      await parent.get(`/v1/fees/checkouts/${c.body.checkoutId}`).expect(404);
      expect(await balanceOf(`gateway_clearing:${ids.account}`)).toBe(200_00);
    });

    it('reconciliation recovers a top-up whose webhook never arrived, and settles both', async () => {
      const c = await parent
        .post('/v1/canteen/topups/checkout', { studentId: school.child, amountMinor: 100_00 })
        .expect(201);
      await pay(c.body.checkoutId, { outcome: 'succeed', deliver: false }).expect(200);
      expect(
        (await parent.get(`/v1/canteen/topups/checkout/${c.body.checkoutId}`).expect(200)).body
          .status,
      ).toBe('created');
      const run = await owner
        .post('/v1/finance/reconciliation', { accountId: ids.account, date: today })
        .expect(201);
      expect(run.body.status).toBe('matched');
      expect(run.body.counts).toEqual({ matched: 1, recovered: 1 });
      const st = await parent.get(`/v1/canteen/topups/checkout/${c.body.checkoutId}`).expect(200);
      expect(st.body.status).toBe('paid');
      expect(st.body.balanceMinor).toBe(800_00);
      // Settled: the clearing account is empty, the bank has the money less 2% charges.
      expect(await balanceOf(`gateway_clearing:${ids.account}`)).toBe(0);
      expect(await balanceOf('gateway_charges')).toBe(6_00);
      // Running it again recovers nothing twice.
      const again = await owner
        .post('/v1/finance/reconciliation', { accountId: ids.account, date: today })
        .expect(201);
      expect(again.body.counts).toEqual({ matched: 2 });
      expect((await wallet(school.child)).wallet.balanceMinor).toBe(800_00);
    });
  });

  describe('the counter', () => {
    it('finds a student by admission number with photo slot, balance and diet', async () => {
      const r = await cashier
        .get(`/v1/canteen/counter/lookup?branchId=${school.mainBranch}&code=a-101`)
        .expect(200);
      expect(r.body.people).toHaveLength(1);
      expect(r.body.people[0]).toMatchObject({
        id: school.child,
        allergies: ['peanut'],
        diets: ['veg'],
        wallet: { balanceMinor: 800_00 },
      });
      const byName = await cashier
        .get(`/v1/canteen/counter/lookup?branchId=${school.mainBranch}&q=diya`)
        .expect(200);
      expect(byName.body.people.map((p: { id: string }) => p.id)).toEqual([school.classmate]);
      await cashier
        .get(`/v1/canteen/counter/lookup?branchId=${school.northBranch}&code=a-101`)
        .expect(403);
    });

    it('refuses food that clashes with an allergy or diet unless overridden, and audits the override', async () => {
      const clash = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [
          { itemId: ids.chikki, quantity: 1 },
          { itemId: ids.omelette, quantity: 1 },
        ],
      }).expect(409);
      expect(clash.body.error.code).toBe('diet_conflict');
      expect(
        clash.body.error.details.conflicts.map((c: { code: string }) => c.code).sort(),
      ).toEqual(['peanut', 'veg']);
      const ok = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [{ itemId: ids.omelette, quantity: 1 }],
        overrideReason: 'Parent phoned: eggs allowed this week',
      }).expect(201);
      expect(ok.body.sale.overridden).toEqual(['veg']);
      expect(ok.body.balanceMinor).toBe(770_00);
      const audit = await sys((trx) =>
        trx
          .selectFrom('app.audit_log')
          .select('metadata')
          .where('action', '=', 'canteen.diet_override')
          .execute(),
      );
      expect(audit).toHaveLength(1);
      // A plain sale: 2 thalis from the wallet, and the purchase alert.
      const s = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [{ itemId: ids.thali, quantity: 2 }],
      }).expect(201);
      expect(s.body.balanceMinor).toBe(650_00);
      const alerts = await sys((trx) =>
        trx
          .selectFrom('app.notification')
          .select('params')
          .where('kind', '=', 'canteen_purchase')
          .where('channel', '=', 'in_app')
          .execute(),
      );
      expect(alerts.length).toBe(2);
    });

    it('takes tax out of the price and posts revenue and tax', async () => {
      const before = {
        rev: await balanceOf('canteen_revenue'),
        tax: await balanceOf('canteen_tax_payable'),
      };
      await sale(cashier, { payMethod: 'cash', lines: [{ itemId: ids.cola, quantity: 1 }] }).expect(
        201,
      );
      // 12% inside 25.00 is 2.68.
      expect((await balanceOf('canteen_tax_payable')) - before.tax).toBe(-2_68);
      expect((await balanceOf('canteen_revenue')) - before.rev).toBe(-(25_00 - 2_68));
    });

    it('twenty counters selling at once never overdraw a wallet', async () => {
      // The classmate's wallet: exactly enough for ten samosas.
      await owner
        .post('/v1/canteen/topups', {
          studentId: school.classmate,
          amountMinor: 100_00,
          method: 'cash',
          idempotencyKey: key(),
        })
        .expect(201);
      const results = await Promise.all(
        Array.from({ length: 20 }, () =>
          sale(cashier, {
            studentId: school.classmate,
            payMethod: 'wallet',
            lines: [{ itemId: ids.samosa, quantity: 1 }],
          }),
        ),
      );
      const codes = results.map((r) => r.status);
      expect(codes.filter((c) => c === 201)).toHaveLength(10);
      expect(codes.filter((c) => c === 409)).toHaveLength(10);
      for (const r of results.filter((x) => x.status === 409))
        expect(r.body.error.code).toBe('insufficient_balance');
      expect((await wallet(school.classmate)).wallet.balanceMinor).toBe(0);
    });

    it("applies the parent's daily limit and blocked categories", async () => {
      await parent
        .put('/v1/canteen/wallets/controls', {
          studentId: school.child,
          dailyLimitMinor: 200_00,
          blockedCategories: ['Drinks'],
          blockedItemIds: [],
        })
        .expect(200);
      await parent
        .put('/v1/canteen/wallets/controls', {
          studentId: school.classmate,
          dailyLimitMinor: 1,
          blockedCategories: [],
          blockedItemIds: [],
        })
        .expect(403);
      const drink = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [{ itemId: ids.cola, quantity: 1 }],
      }).expect(409);
      expect(drink.body.error.code).toBe('wallet_control');
      // Already spent 150.00 today (omelette and two thalis): 60.00 more passes the 200.00 limit.
      const over = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [{ itemId: ids.thali, quantity: 1 }],
      }).expect(409);
      expect(over.body.error.details.refusals[0]).toMatchObject({
        kind: 'daily_limit',
        limitMinor: 200_00,
        spentMinor: 150_00,
      });
      await parent
        .put('/v1/canteen/wallets/controls', {
          studentId: school.child,
          dailyLimitMinor: null,
          blockedCategories: [],
          blockedItemIds: [],
        })
        .expect(200);
    });

    it('packaged stock goes down per sale, refuses when sold out, and a void puts it back', async () => {
      const s = await sale(cashier, {
        studentId: school.child,
        payMethod: 'wallet',
        lines: [{ itemId: ids.juice, quantity: 2 }],
      }).expect(201);
      expect(
        (
          await sale(cashier, {
            studentId: school.child,
            payMethod: 'wallet',
            lines: [{ itemId: ids.juice, quantity: 2 }],
          }).expect(409)
        ).body.error.code,
      ).toBe('sold_out');
      const onHand = async () =>
        Number(
          (
            await sys((trx) =>
              trx
                .selectFrom('app.inventory_item')
                .select('on_hand')
                .where('id', '=', ids.stockJuice!)
                .executeTakeFirstOrThrow(),
            )
          ).on_hand,
        );
      expect(await onHand()).toBe(1);
      const before = (await wallet(school.child)).wallet.balanceMinor;
      await cashier
        .post(`/v1/canteen/sales/${s.body.sale.id}/void`, { reason: 'Wrong item' })
        .expect(403);
      const v = await owner
        .post(`/v1/canteen/sales/${s.body.sale.id}/void`, { reason: 'Wrong item' })
        .expect(200);
      expect(v.body.balanceMinor).toBe(before + 40_00);
      expect(await onHand()).toBe(3);
      expect(
        (
          await owner
            .post(`/v1/canteen/sales/${s.body.sale.id}/void`, { reason: 'Again' })
            .expect(409)
        ).body.error.code,
      ).toBe('already_voided');
    });

    it('answers sales quickly', async () => {
      const times: number[] = [];
      await owner
        .post('/v1/canteen/topups', {
          studentId: school.classmate,
          amountMinor: 5000_00,
          method: 'cash',
          idempotencyKey: key(),
        })
        .expect(201);
      for (let i = 0; i < 40; i++) {
        const t0 = performance.now();
        await sale(cashier, {
          studentId: school.classmate,
          payMethod: 'wallet',
          lines: [{ itemId: ids.samosa, quantity: 1 }],
        }).expect(201);
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      expect(times[Math.floor(times.length * 0.95)]!).toBeLessThan(SALE_P95_MS);
    });
  });

  describe('offline sales', () => {
    it('syncs exactly once: within the allowance from the wallet, past it unpaid', async () => {
      // The north-branch student has no wallet; use the classmate, topped up to 20.00.
      const w = await wallet(school.classmate);
      await owner
        .post('/v1/canteen/refunds', {
          walletId: w.wallet.id,
          amountMinor: w.wallet.balanceMinor - 20_00,
          method: 'cash',
          reason: 'Leaving the canteen plan',
        })
        .expect(201);
      expect((await wallet(school.classmate)).wallet.balanceMinor).toBe(20_00);
      const soldAt = new Date(Date.now() - 30 * 60_000).toISOString();
      const batch = {
        branchId: school.mainBranch,
        counter: 'Counter 2',
        sales: [
          // 20.00 - 60.00 = -40.00: within the 50.00 allowance.
          {
            studentId: school.classmate,
            payMethod: 'wallet',
            lines: [{ itemId: ids.thali, quantity: 1 }],
            idempotencyKey: key(),
            soldAt,
          },
          // -40.00 - 30.00 = -70.00: past it, so unpaid.
          {
            studentId: school.classmate,
            payMethod: 'wallet',
            lines: [{ itemId: ids.omelette, quantity: 1 }],
            idempotencyKey: key(),
            soldAt,
          },
          // The peanut clash was handed over offline: recorded, flagged, audited.
          {
            studentId: school.child,
            payMethod: 'wallet',
            lines: [{ itemId: ids.chikki, quantity: 1 }],
            idempotencyKey: key(),
            soldAt,
          },
        ],
      };
      const r = await cashier.post('/v1/canteen/sales/sync').send(batch).expect(200);
      expect(r.body.results.map((x: { ok: boolean; status: string }) => [x.ok, x.status])).toEqual([
        [true, 'completed'],
        [true, 'unpaid'],
        [true, 'completed'],
      ]);
      expect((await wallet(school.classmate)).wallet.balanceMinor).toBe(-40_00);
      // A retried sync changes nothing.
      const again = await cashier.post('/v1/canteen/sales/sync').send(batch).expect(200);
      expect(again.body.results.every((x: { replayed: boolean }) => x.replayed)).toBe(true);
      expect((await wallet(school.classmate)).wallet.balanceMinor).toBe(-40_00);
      const overrides = await sys((trx) =>
        trx
          .selectFrom('app.canteen_sale')
          .select(['overridden', 'override_reason', 'offline'])
          .where('counter', '=', 'Counter 2')
          .where('student_id', '=', school.child)
          .execute(),
      );
      expect(overrides[0]).toMatchObject({ overridden: ['peanut'], offline: true });

      // Online, a negative wallet buys nothing until topped up.
      expect(
        (
          await sale(cashier, {
            studentId: school.classmate,
            payMethod: 'wallet',
            lines: [{ itemId: ids.samosa, quantity: 1 }],
          }).expect(409)
        ).body.error.code,
      ).toBe('insufficient_balance');
      // The unpaid one is settled at the office in cash.
      const unpaid = await owner
        .get(`/v1/canteen/sales?branchId=${school.mainBranch}&status=unpaid`)
        .expect(200);
      expect(unpaid.body.sales).toHaveLength(1);
      const receivableBefore = await balanceOf('canteen_receivable');
      expect(receivableBefore).toBe(30_00);
      await owner
        .post(`/v1/canteen/sales/${unpaid.body.sales[0].id}/settle`, { method: 'cash' })
        .expect(200);
      expect(await balanceOf('canteen_receivable')).toBe(0);
      await owner
        .post(`/v1/canteen/sales/${unpaid.body.sales[0].id}/settle`, { method: 'cash' })
        .expect(409);
    });
  });

  describe('pre-orders', () => {
    it('a parent pre-orders before the cut-off; the kitchen sees it; cancelling refunds it', async () => {
      const tomorrow = addDays(today, 1);
      const m = await owner
        .put('/v1/canteen/menus', {
          branchId: school.mainBranch,
          date: tomorrow,
          slot: 'lunch',
          preorderCutoffAt: new Date(Date.now() + 3 * 3_600_000).toISOString(),
          items: [{ itemId: ids.thali, maxPreorders: 2 }, { itemId: ids.samosa }],
        })
        .expect(200);
      ids.menu = m.body.menuId;
      const menus = await parent
        .get(`/v1/canteen/menus?branchId=${school.mainBranch}&from=${tomorrow}`)
        .expect(200);
      expect(menus.body.menus[0]).toMatchObject({ slot: 'lunch', preorderOpen: true });
      const before = (await wallet(school.child)).wallet.balanceMinor;
      const p = await parent
        .post('/v1/canteen/preorders', {
          menuId: ids.menu,
          studentId: school.child,
          lines: [{ itemId: ids.thali, quantity: 1 }],
          idempotencyKey: key(),
        })
        .expect(201);
      expect(p.body.balanceMinor).toBe(before - 60_00);
      await parent
        .post('/v1/canteen/preorders', {
          menuId: ids.menu,
          studentId: school.classmate,
          lines: [{ itemId: ids.thali, quantity: 1 }],
          idempotencyKey: key(),
        })
        .expect(403);
      // Not on the menu; a clash a parent cannot override; the cap.
      expect(
        (
          await parent
            .post('/v1/canteen/preorders', {
              menuId: ids.menu,
              studentId: school.child,
              lines: [{ itemId: ids.cola, quantity: 1 }],
              idempotencyKey: key(),
            })
            .expect(409)
        ).body.error.code,
      ).toBe('not_on_menu');
      expect(
        (
          await parent
            .post('/v1/canteen/preorders', {
              menuId: ids.menu,
              studentId: school.child,
              lines: [{ itemId: ids.thali, quantity: 2 }],
              idempotencyKey: key(),
            })
            .expect(409)
        ).body.error.code,
      ).toBe('sold_out');
      const prep = await cashier.get(`/v1/canteen/menus/${ids.menu}/prep`).expect(200);
      expect(prep.body.totals).toEqual([{ itemId: ids.thali, name: 'Veg thali', quantity: 1 }]);
      const mine = await parent.get('/v1/canteen/mine').expect(200);
      expect(mine.body.people[0].preorders[0]).toMatchObject({
        status: 'placed',
        cancellable: true,
      });
      await parent.post(`/v1/canteen/preorders/${p.body.preorderId}/cancel`).expect(200);
      expect((await wallet(school.child)).wallet.balanceMinor).toBe(before);
      await parent.post(`/v1/canteen/preorders/${p.body.preorderId}/cancel`).expect(409);
    });

    it('closing the menu marks pre-orders nobody collected, and the clock closes past menus', async () => {
      const p = await parent
        .post('/v1/canteen/preorders', {
          menuId: ids.menu,
          studentId: school.child,
          lines: [{ itemId: ids.samosa, quantity: 2 }],
          idempotencyKey: key(),
        })
        .expect(201);
      const q = await parent
        .post('/v1/canteen/preorders', {
          menuId: ids.menu,
          studentId: school.child,
          lines: [{ itemId: ids.samosa, quantity: 1 }],
          idempotencyKey: key(),
        })
        .expect(201);
      await cashier.post(`/v1/canteen/preorders/${q.body.preorderId}/collect`).expect(200);
      await cashier.post(`/v1/canteen/preorders/${q.body.preorderId}/collect`).expect(409);
      // The menu moves to yesterday; the nightly clock closes it (charge: the money stays spent).
      await sys((trx) =>
        trx
          .updateTable('app.canteen_menu')
          .set({ menu_date: addDays(today, -1) })
          .where('id', '=', ids.menu!)
          .execute(),
      );
      const before = (await wallet(school.child)).wallet.balanceMinor;
      const r = await region().app.get(CanteenClockService).tick();
      expect(r.closed).toBeGreaterThanOrEqual(1);
      expect(r.unbalanced).toBe(0);
      const rows = await sys((trx) =>
        trx
          .selectFrom('app.canteen_preorder')
          .select(['id', 'status'])
          .where('id', 'in', [p.body.preorderId, q.body.preorderId])
          .execute(),
      );
      expect(Object.fromEntries(rows.map((x) => [x.id, x.status]))).toEqual({
        [p.body.preorderId]: 'uncollected',
        [q.body.preorderId]: 'collected',
      });
      expect((await wallet(school.child)).wallet.balanceMinor).toBe(before);
      expect((await region().app.get(CanteenClockService).tick()).closed).toBe(0);
    });
  });

  describe('postpaid and the books', () => {
    it('postpaid sales become one fee invoice per student under the Canteen head', async () => {
      expect(
        (
          await sale(cashier, {
            studentId: school.classmate,
            payMethod: 'fee_account',
            lines: [{ itemId: ids.samosa, quantity: 1 }],
          }).expect(409)
        ).body.error.code,
      ).toBe('prepaid_only');
      await owner
        .put('/v1/canteen/settings', {
          paymentMode: 'postpaid',
          offlineAllowanceMinor: 50_00,
          lowBalanceMinor: 20_00,
          uncollected: 'charge',
          purchaseAlerts: false,
        })
        .expect(200);
      await sale(cashier, {
        studentId: school.child,
        payMethod: 'fee_account',
        lines: [{ itemId: ids.thali, quantity: 1 }],
      }).expect(201);
      await sale(cashier, {
        studentId: school.child,
        payMethod: 'fee_account',
        lines: [{ itemId: ids.samosa, quantity: 3 }],
      }).expect(201);
      await cashier.post('/v1/canteen/billing/run', { through: today }).expect(403);
      const run = await owner.post('/v1/canteen/billing/run', { through: today }).expect(200);
      expect(run.body.invoices).toEqual([
        expect.objectContaining({ studentId: school.child, amountMinor: 90_00, sales: 2 }),
      ]);
      expect(
        (await owner.post('/v1/canteen/billing/run', { through: today }).expect(200)).body.invoices,
      ).toEqual([]);
      const fees = await parent.get(`/v1/fees/students/${school.child}`).expect(200);
      expect(
        fees.body.invoices.some((i: { title: string }) => i.title.startsWith('Canteen:')),
      ).toBe(true);
    });

    it('wallets, their entries and the ledger liability agree', async () => {
      const r = await owner.post('/v1/canteen/reports/balance-check').expect(200);
      expect(r.body.checks).toHaveLength(1);
      expect(r.body.checks[0].balanced).toBe(true);
      expect(r.body.checks[0].walletsMinor).toBe(-(await balanceOf('canteen_wallets')));
      // The entry log is append-only for the application.
      await expect(
        sys((trx) =>
          trx.updateTable('app.canteen_wallet_entry').set({ amount_minor: 1 }).execute(),
        ),
      ).rejects.toThrow();
      const sum = await owner
        .get(`/v1/canteen/reports/summary?from=${addDays(today, -1)}&to=${today}`)
        .expect(200);
      expect(sum.body.wallets.count).toBe(2);
      expect(sum.body.dietOverrides).toBe(2);
      expect(sum.body.topItems.length).toBeGreaterThan(0);
      await cashier.get('/v1/canteen/reports/summary').expect(403);
    });
  });
});
