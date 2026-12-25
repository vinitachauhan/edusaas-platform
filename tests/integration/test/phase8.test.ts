import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decryptSecret } from '@edusaas/identity';
import { FeesClockService } from '../../../apps/api/src/fees/fees-clock.service';
import { PLATFORM_FLAG } from '../../../apps/api/src/fees/fees.service';
import {
  SIMULATED_SIGNATURE_HEADER,
  SimulatedFeeGateway,
} from '../../../apps/api/src/fees/gateways';
import { FeatureFlags } from '../../../apps/api/src/flags/feature-flags.service';
import type { TenantTrx } from '../../../apps/api/src/tenancy/tenant-db.service';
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
const todayIn = (tz: string) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
const addDays = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

interface Invoice {
  id: string;
  title: string;
  dueOn: string;
  status: string;
  fineMinor: number;
  concessionMinor: number;
  outstandingMinor: number;
}

/**
 * Phase 8 (ADR 0010): fee structures, concessions, fines, the double-entry ledger, manual
 * and gateway payments in bypass mode, platform mode behind its flag, receipts, refunds,
 * cheque bounces, reconciliation against the gateway's settlement report, expenses,
 * payouts with two-person approval and a balance that never goes negative, reminders,
 * fee-dues holds, reports and exports.
 */
describe('Phase 8: fees, ledger and payouts', () => {
  let world: World;
  let school: SchoolFixture;
  let owner: Client;
  let accountant: Client;
  let parent: Client; // the child's mother
  let parent2: Client; // the classmate's father
  let platformOn = false;
  const today = todayIn(TZ);
  const due1 = addDays(today, -40);
  const due2 = addDays(today, 20);
  const ids = {} as Record<
    | 'year'
    | 'tuition'
    | 'transport'
    | 'structure'
    | 'sibling'
    | 'own'
    | 'platform'
    | 'cashPayment'
    | 'onlinePayment'
    | 'platformPayment'
    | 'set',
    string
  >;

  const region = () => world.regions.in;
  const db = <T>(fn: (trx: TenantTrx) => Promise<T>) => region().asSystem(school.tenantId, fn);
  const fees = (c: Client, studentId: string) =>
    c.get(`/v1/fees/students/${studentId}`).expect(200);
  const pay = (checkoutId: string, body: object) =>
    request(region().url)
      .post(`/v1/simulated-fee-gateway/${school.tenantId}/${checkoutId}`)
      .set('accept', 'application/json')
      .send(body);

  async function guardian(
    studentId: string,
    name: string,
    email: string,
    relationship: 'mother' | 'father',
  ) {
    await owner
      .post(`/v1/students/${studentId}/guardians`, {
        guardian: { fullName: name, email },
        relationship,
      })
      .expect(201);
    const s = await owner.get(`/v1/students/${studentId}`).expect(200);
    const g = (s.body.guardians as { id: string; fullName: string }[]).find(
      (x) => x.fullName === name,
    )!;
    await owner.post(`/v1/guardians/${g.id}/invite`, { identifier: email }).expect(201);
    return api(
      world,
      'in',
      await regionSession(world, await otpLogin(world, email), 'in'),
      school.tenantId,
    );
  }

  beforeAll(async () => {
    world = await startWorld();
    school = await seedSchool(region(), 'p8school', 'owner@p8school.test');
    owner = api(
      world,
      'in',
      (await mfaSession(world, school.ownerEmail, 'in')).token,
      school.tenantId,
    );
    ids.year = (
      await owner
        .post('/v1/academic-years', {
          name: 'This year',
          startsOn: addDays(today, -200),
          endsOn: addDays(today, 200),
          isCurrent: true,
        })
        .expect(201)
    ).body.id;
    const staffId = (
      await owner
        .post('/v1/staff', {
          fullName: 'Kiran Shah',
          email: 'kiran@p8school.test',
          branchId: school.mainBranch,
          subjectIds: [],
        })
        .expect(201)
    ).body.id as string;
    await owner
      .post(`/v1/staff/${staffId}/invite`, {
        roleId: school.roleIds.accountant,
        scope: { type: 'branch', branchId: school.mainBranch },
        identifier: 'kiran@p8school.test',
      })
      .expect(201);
    accountant = api(
      world,
      'in',
      (await mfaSession(world, 'kiran@p8school.test', 'in')).token,
      school.tenantId,
    );
    parent = await guardian(school.child, 'Asha Rao', 'asha@p8school.test', 'mother');
    parent2 = await guardian(school.classmate, 'Vikram Sen', 'vikram@p8school.test', 'father');
    // Q8 is a control-plane flag; here it is switched per test.
    vi.spyOn(region().app.get(FeatureFlags), 'isOn').mockImplementation(
      async (_t: string, key: string) => key === PLATFORM_FLAG && platformOn,
    );
  });
  afterAll(async () => world?.close());

  describe('setup', () => {
    it('creates heads and a structure with instalments and a capped per-day fine', async () => {
      ids.tuition = (
        await accountant.post('/v1/fees/heads', { name: 'Tuition' }).expect(201)
      ).body.id;
      ids.transport = (
        await accountant.post('/v1/fees/heads', { name: 'Transport' }).expect(201)
      ).body.id;
      await accountant.post('/v1/fees/heads', { name: 'tuition' }).expect(409);
      const s = await accountant
        .post('/v1/fees/structures', {
          groupId: school.class8,
          name: 'Class 8 fees',
          fine: { kind: 'per_day', amountMinor: 1000, graceDays: 5, capMinor: 20000 },
          instalments: [
            {
              name: 'Term 1',
              dueOn: due1,
              lines: [
                { headId: ids.tuition, amountMinor: 300000 },
                { headId: ids.transport, amountMinor: 50000 },
              ],
            },
            {
              name: 'Term 2',
              dueOn: due2,
              lines: [
                { headId: ids.tuition, amountMinor: 300000 },
                { headId: ids.transport, amountMinor: 50000 },
              ],
            },
          ],
        })
        .expect(201);
      ids.structure = s.body.id;
      expect(s.body.instalments.map((i: { totalMinor: number }) => i.totalMinor)).toEqual([
        350000, 350000,
      ]);
    });

    it('applies the structure to the class once, however often it is applied', async () => {
      const a = await accountant.post(`/v1/fees/structures/${ids.structure}/apply`, {}).expect(201);
      expect(a.body).toEqual({ students: 2, invoicesCreated: 4 });
      const again = await accountant
        .post(`/v1/fees/structures/${ids.structure}/apply`, {})
        .expect(201);
      expect(again.body.invoicesCreated).toBe(0);
      // Amounts are frozen once invoices exist; the name and fine rule are not.
      await accountant
        .put(`/v1/fees/structures/${ids.structure}`, {
          name: 'Class 8 fees',
          instalments: [
            { name: 'All', dueOn: due2, lines: [{ headId: ids.tuition, amountMinor: 1 }] },
          ],
        })
        .expect(409);
      const child = await fees(accountant, school.child);
      expect(child.body.invoices).toHaveLength(2);
      expect(child.body.invoices[0].fineMinor).toBe(20000); // capped, shown before it is levied
    });

    it('a concession needs a second person to approve it, then reprices unpaid invoices', async () => {
      ids.sibling = (
        await accountant
          .post('/v1/fees/concession-types', { name: 'Sibling', kind: 'percent', value: 10 })
          .expect(201)
      ).body.id;
      const c = await accountant
        .post('/v1/fees/concessions', {
          studentId: school.classmate,
          typeId: ids.sibling,
          reason: 'Elder sister in Class 10',
        })
        .expect(201);
      const self = await accountant
        .post(`/v1/fees/concessions/${c.body.id}/decision`, { decision: 'approve' })
        .expect(403);
      expect(self.body.error.code).toBe('same_person');
      const ok = await owner
        .post(`/v1/fees/concessions/${c.body.id}/decision`, { decision: 'approve' })
        .expect(201);
      expect(ok.body.invoicesChanged).toBe(2);
      const mate = await fees(accountant, school.classmate);
      expect(mate.body.invoices.map((i: Invoice) => i.concessionMinor)).toEqual([35000, 35000]);
    });

    it('stores gateway secrets encrypted and never returns them', async () => {
      const r = await owner
        .post('/v1/fees/gateway-accounts', {
          provider: 'razorpay',
          label: 'Our Razorpay',
          keyId: 'rzp_test_x',
          secret: 'shh-secret',
          webhookSecret: 'whsec-1',
        })
        .expect(201);
      expect(JSON.stringify(r.body)).not.toContain('shh-secret');
      expect(r.body).toMatchObject({ hasSecret: true, hasWebhookSecret: true });
      expect(r.body.webhookUrl).toContain(`/v1/fee-webhooks/${school.tenantId}/${r.body.id}`);
      const row = await db((trx) =>
        trx
          .selectFrom('app.gateway_account')
          .selectAll()
          .where('id', '=', r.body.id)
          .executeTakeFirstOrThrow(),
      );
      expect(row.secret_enc).not.toContain('shh-secret');
      await owner
        .patch(`/v1/fees/gateway-accounts/${r.body.id}`, { status: 'disabled' })
        .expect(200);
      // Platform accounts wait for the Q8 flag.
      const p = await owner
        .post('/v1/fees/gateway-accounts', {
          provider: 'simulated',
          mode: 'platform',
          label: 'Platform',
        })
        .expect(403);
      expect(p.body.error.code).toBe('platform_mode_off');
      ids.own = (
        await owner
          .post('/v1/fees/gateway-accounts', { provider: 'simulated', label: 'Simulated' })
          .expect(201)
      ).body.id;
    });
  });

  describe('the fees clock', () => {
    it('levies earned fines and queues reminders once per stage', async () => {
      const clock = region().app.get(FeesClockService);
      const r = await clock.tickTenant(school.tenantId, { reconcile: false });
      expect(r.fines).toBe(2);
      expect((await clock.tickTenant(school.tenantId, { reconcile: false })).fines).toBe(0);
      const remind = await clock.tickTenant(school.tenantId, {
        today: addDays(due2, -3),
        reconcile: false,
      });
      expect(remind.reminders).toBeGreaterThan(0);
      expect(
        (await clock.tickTenant(school.tenantId, { today: addDays(due2, -3), reconcile: false }))
          .reminders,
      ).toBe(0);
      await region().notifications.idle();
      const rows = await db((trx) =>
        trx
          .selectFrom('app.notification')
          .select(['kind', 'channel', 'params'])
          .where('kind', '=', 'fee_reminder')
          .execute(),
      );
      expect(rows.length).toBe(remind.reminders);
    });
  });

  describe('bypass mode: manual and gateway payments', () => {
    it('the Accountant records cash: fine first, gapless receipt, idempotent replay', async () => {
      const body = { amountMinor: 370000, method: 'cash', idempotencyKey: 'counter-0001' };
      const p = await accountant
        .post(`/v1/fees/students/${school.child}/payments`, body)
        .expect(201);
      expect(p.body.receiptNo).toMatch(/^RCT\/\d{4}-\d{2}\/000001$/);
      ids.cashPayment = p.body.paymentId;
      const again = await accountant
        .post(`/v1/fees/students/${school.child}/payments`, body)
        .expect(201);
      expect(again.body).toMatchObject({ paymentId: p.body.paymentId, duplicate: true });
      const s = await fees(accountant, school.child);
      expect(s.body.invoices.map((i: Invoice) => i.status)).toEqual(['paid', 'open']);
      expect(s.body.totals.outstandingMinor).toBe(350000);
      const pdf = await accountant.get(`/v1/fees/payments/${ids.cashPayment}/receipt`).expect(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(
        Buffer.from(pdf.body as Buffer)
          .subarray(0, 5)
          .toString(),
      ).toBe('%PDF-');
    });

    it('cheques and transfers need a reference; branch scope limits the Accountant', async () => {
      await accountant
        .post(`/v1/fees/students/${school.classmate}/payments`, {
          amountMinor: 1000,
          method: 'cheque',
          idempotencyKey: 'counter-0002',
        })
        .expect(400);
      await accountant
        .post(`/v1/fees/students/${school.northStudent}/payments`, {
          amountMinor: 1000,
          method: 'cash',
          idempotencyKey: 'counter-0003',
        })
        .expect(403);
    });

    it('withholds results for overdue fees, and only for those who owe', async () => {
      const scheme = await owner
        .post('/v1/grading/schemes', { name: 'CBSE', templateKey: 'cbse' })
        .expect(201);
      const assessment = await owner
        .post('/v1/assessments', {
          groupId: school.class8,
          name: 'Half-yearly',
          kind: 'exam',
          startsOn: addDays(today, -10),
        })
        .expect(201);
      await owner
        .post(`/v1/assessments/${assessment.body.id}/components`, {
          subjectId: school.maths,
          maxMarks: 80,
        })
        .expect(201);
      ids.set = (
        await owner
          .post('/v1/results/sets', {
            groupId: school.class8,
            name: 'Term 1',
            schemeVersionId: scheme.body.versionId,
            assessments: [{ assessmentId: assessment.body.id, weight: 1 }],
          })
          .expect(201)
      ).body.id;
      await accountant
        .post(`/v1/results/sets/${ids.set}/fee-holds`, { action: 'withhold' })
        .expect(409);
      await db((trx) =>
        trx
          .insertInto('app.result_setting')
          .values({ tenant_id: school.tenantId, hold_for_fee_dues: true, updated_at: new Date() })
          .onConflict((oc) => oc.column('tenant_id').doUpdateSet({ hold_for_fee_dues: true }))
          .execute(),
      );
      const h = await accountant
        .post(`/v1/results/sets/${ids.set}/fee-holds`, { action: 'withhold' })
        .expect(201);
      expect(h.body).toMatchObject({ students: 1, overdue: 1 }); // the classmate; the child paid Term 1
    });

    it('a parent pays online through the organisation’s own gateway; the webhook records it', async () => {
      const mine = await parent.get('/v1/fees/mine').expect(200);
      expect(mine.body.students).toHaveLength(1);
      expect(mine.body.students[0].totals.outstandingMinor).toBe(350000);
      await parent.post('/v1/fees/checkouts', { studentId: school.classmate }).expect(403);
      const c = await parent.post('/v1/fees/checkouts', { studentId: school.child }).expect(201);
      expect(c.body.url).toContain(
        `/v1/simulated-fee-gateway/${school.tenantId}/${c.body.checkoutId}`,
      );
      const r = await pay(c.body.checkoutId, { outcome: 'succeed', method: 'upi' }).expect(200);
      expect(r.body.delivered).toMatchObject({ ok: true, status: 'processed' });
      const st = await parent.get(`/v1/fees/checkouts/${c.body.checkoutId}`).expect(200);
      expect(st.body.status).toBe('paid');
      ids.onlinePayment = st.body.payment.id;
      expect((await fees(parent, school.child)).body.totals.outstandingMinor).toBe(0);
      await pay(c.body.checkoutId, { outcome: 'succeed' }).expect(409);
      await region().notifications.idle();
    });

    it('webhooks are verified per account and processed once per event', async () => {
      const raw = JSON.stringify({ id: 'evt_fixed_1', type: 'refund.succeeded', ref: 'nothing' });
      const url = `/v1/fee-webhooks/${school.tenantId}/${ids.own}`;
      const bad = await request(region().url)
        .post(url)
        .set('content-type', 'application/json')
        .set(SIMULATED_SIGNATURE_HEADER, 'ab'.repeat(32))
        .send(raw);
      expect(bad.status).toBe(401);
      const enc = await db((trx) =>
        trx
          .selectFrom('app.gateway_account')
          .select('webhook_secret_enc')
          .where('id', '=', ids.own)
          .executeTakeFirstOrThrow(),
      );
      const sig = SimulatedFeeGateway.sign(
        decryptSecret(world.apiEnv.in.MFA_ENCRYPTION_KEY, enc.webhook_secret_enc!),
        raw,
      );
      const send = () =>
        request(region().url)
          .post(url)
          .set('content-type', 'application/json')
          .set(SIMULATED_SIGNATURE_HEADER, sig)
          .send(raw);
      expect((await send()).body).toMatchObject({ ok: true });
      expect((await send()).body).toMatchObject({ duplicate: true });
    });
  });

  describe('platform mode (behind the Q8 flag)', () => {
    it('collects into the platform balance, and both modes look the same in receipts and reports', async () => {
      platformOn = true;
      ids.platform = (
        await owner
          .post('/v1/fees/gateway-accounts', {
            provider: 'simulated',
            mode: 'platform',
            label: 'Platform',
          })
          .expect(201)
      ).body.id;
      const c = await parent2
        .post('/v1/fees/checkouts', { studentId: school.classmate })
        .expect(201);
      const due = (await fees(accountant, school.classmate)).body.totals.outstandingMinor;
      expect(c.body.amountMinor).toBe(due);
      await pay(c.body.checkoutId, { outcome: 'succeed', method: 'card' }).expect(200);
      ids.platformPayment = (
        await parent2.get(`/v1/fees/checkouts/${c.body.checkoutId}`).expect(200)
      ).body.payment.id;
      const bal = await accountant.get('/v1/finance/platform-balance').expect(200);
      // The simulated gateway keeps 2% as the platform's fee.
      expect(bal.body.balanceMinor).toBe(due - Math.round(due * 0.02));

      const report = await accountant
        .get(`/v1/fees/reports/collection?from=${today}&to=${today}`)
        .expect(200);
      const rows = report.body.payments as Record<string, unknown>[];
      const online = rows.find((p) => p.id === ids.onlinePayment)!;
      const platform = rows.find((p) => p.id === ids.platformPayment)!;
      expect(Object.keys(platform).sort()).toEqual(Object.keys(online).sort());
      expect([online.mode, platform.mode]).toEqual(['bypass', 'platform']);
      expect(report.body.totals.byMode).toEqual({ bypass: 370000 + 350000, platform: due });
      for (const id of [ids.cashPayment, ids.onlinePayment, ids.platformPayment]) {
        const pdf = await accountant.get(`/v1/fees/payments/${id}/receipt`).expect(200);
        expect(
          Buffer.from(pdf.body as Buffer)
            .subarray(0, 5)
            .toString(),
        ).toBe('%PDF-');
      }
      const csv = await accountant
        .get(`/v1/fees/reports/collection?from=${today}&to=${today}&format=csv`)
        .expect(200);
      expect(csv.text).toContain('platform');
      const h = await accountant
        .post(`/v1/results/sets/${ids.set}/fee-holds`, { action: 'release' })
        .expect(201);
      expect(h.body.students).toBe(1);
    });
  });

  describe('reconciliation', () => {
    it('recovers a payment whose webhook never arrived, then flags a mismatch', async () => {
      const charge = await owner
        .post(`/v1/fees/students/${school.child}/invoices`, {
          headId: ids.transport,
          title: 'Trip',
          amountMinor: 10000,
          dueOn: addDays(today, 10),
        })
        .expect(201);
      expect(charge.body.id).toBeTruthy();
      platformOn = false; // the organisation's own gateway takes this one
      const c = await parent.post('/v1/fees/checkouts', { studentId: school.child }).expect(201);
      platformOn = true;
      await pay(c.body.checkoutId, { outcome: 'succeed', deliver: false }).expect(200);
      expect(
        (await parent.get(`/v1/fees/checkouts/${c.body.checkoutId}`).expect(200)).body.status,
      ).toBe('created');

      const run = await accountant
        .post('/v1/finance/reconciliation', { accountId: ids.own, date: today })
        .expect(201);
      expect(run.body.status).toBe('matched');
      expect(run.body.counts).toEqual({ matched: 1, recovered: 1 });
      expect(
        (await parent.get(`/v1/fees/checkouts/${c.body.checkoutId}`).expect(200)).body.status,
      ).toBe('paid');
      expect((await fees(parent, school.child)).body.totals.outstandingMinor).toBe(0);

      const platformRun = await accountant
        .post('/v1/finance/reconciliation', { accountId: ids.platform, date: today })
        .expect(201);
      expect(platformRun.body.status).toBe('matched');

      // The gateway's books disagree with ours about the first online payment.
      const ref = await db((trx) =>
        trx
          .selectFrom('app.fee_payment')
          .select('gateway_ref')
          .where('id', '=', ids.onlinePayment)
          .executeTakeFirstOrThrow(),
      );
      await db((trx) =>
        trx
          .updateTable('app.simulated_gateway_txn')
          .set({ amount_minor: 349000 })
          .where('ref', '=', ref.gateway_ref!)
          .execute(),
      );
      const again = await accountant
        .post('/v1/finance/reconciliation', { accountId: ids.own, date: today })
        .expect(201);
      expect(again.body.status).toBe('discrepancies');
      const detail = await accountant
        .get(`/v1/finance/reconciliation/${again.body.runId}`)
        .expect(200);
      expect(
        detail.body.items.find((i: { outcome: string }) => i.outcome === 'amount_mismatch'),
      ).toMatchObject({
        ourAmountMinor: 350000,
        gatewayAmountMinor: 349000,
      });
      // The recovered payment is not recorded twice on the rerun.
      const n = await db((trx) =>
        trx
          .selectFrom('app.fee_payment')
          .select('id')
          .where('checkout_id', '=', c.body.checkoutId)
          .execute(),
      );
      expect(n).toHaveLength(1);
    });
  });

  describe('payouts and expenses', () => {
    it('concurrent platform payouts never take the balance below zero', async () => {
      await owner
        .post('/v1/finance/deposits', { amountMinor: 100000, reference: 'NEFT-1' })
        .expect(201);
      const balance = (await owner.get('/v1/finance/platform-balance').expect(200)).body
        .balanceMinor as number;
      const each = Math.floor(balance * 0.4);
      const created = [];
      for (let k = 0; k < 5; k++)
        created.push(
          (
            await accountant
              .post('/v1/finance/payouts', {
                purpose: 'vendor',
                payeeName: `Vendor ${k}`,
                payeeAccount: `acc-${k}`,
                amountMinor: each,
                mode: 'platform',
                branchId: school.mainBranch,
              })
              .expect(201)
          ).body.id as string,
        );
      const self = await accountant.post(`/v1/finance/payouts/${created[0]}/approve`).expect(403);
      expect(self.body.error.code).toBe('forbidden'); // payouts.approve is the Director's or owner's
      const results = await Promise.all(
        created.map((id) => owner.post(`/v1/finance/payouts/${id}/approve`)),
      );
      const ok = results.filter((r) => r.status === 201);
      const refused = results.filter((r) => r.status === 409);
      expect(ok).toHaveLength(2);
      expect(refused).toHaveLength(3);
      for (const r of refused) expect(r.body.error.code).toBe('insufficient_balance');
      for (const r of ok) expect(r.body.status).toBe('paid');
      const after = (await owner.get('/v1/finance/platform-balance').expect(200)).body.balanceMinor;
      expect(after).toBe(balance - 2 * each);
      expect(after).toBeGreaterThanOrEqual(0);
    });

    it('a failed platform payout puts the money back', async () => {
      const before = (await owner.get('/v1/finance/platform-balance').expect(200)).body
        .balanceMinor;
      const p = await accountant
        .post('/v1/finance/payouts', {
          purpose: 'vendor',
          payeeName: 'Bad',
          payeeAccount: 'fail-acct',
          amountMinor: 1000,
          mode: 'platform',
          branchId: school.mainBranch,
        })
        .expect(201);
      const r = await owner.post(`/v1/finance/payouts/${p.body.id}/approve`).expect(201);
      expect(r.body).toMatchObject({
        status: 'failed',
        failureReason: 'Beneficiary account rejected',
      });
      expect((await owner.get('/v1/finance/platform-balance').expect(200)).body.balanceMinor).toBe(
        before,
      );
    });

    it('bypass payouts are recorded paid after a second person approves; the requester cannot', async () => {
      const p = await owner
        .post('/v1/finance/payouts', {
          purpose: 'salary',
          payeeName: 'Kiran Shah',
          amountMinor: 5000,
          branchId: school.mainBranch,
        })
        .expect(201);
      const same = await owner.post(`/v1/finance/payouts/${p.body.id}/approve`).expect(403);
      expect(same.body.error.code).toBe('same_person');
      const q = await accountant
        .post('/v1/finance/payouts', {
          purpose: 'vendor',
          payeeName: 'Stationers',
          amountMinor: 2500,
          branchId: school.mainBranch,
        })
        .expect(201);
      expect(
        (await owner.post(`/v1/finance/payouts/${q.body.id}/approve`).expect(201)).body.status,
      ).toBe('paid');
      expect(
        (
          await owner
            .post(`/v1/finance/payouts/${q.body.id}/reject`, { reason: 'late' })
            .expect(409)
        ).body.error.code,
      ).toBe('payout_decided');
    });

    it('expenses post to the ledger; voiding posts a reversal', async () => {
      const e = await accountant
        .post('/v1/finance/expenses', {
          category: 'utilities',
          amountMinor: 12000,
          spentOn: today,
          paidFrom: 'bank',
          payee: 'Power Co',
          branchId: school.mainBranch,
        })
        .expect(201);
      await accountant
        .post(`/v1/finance/expenses/${e.body.id}/void`, { reason: 'Entered twice' })
        .expect(201);
      await accountant
        .post(`/v1/finance/expenses/${e.body.id}/void`, { reason: 'Again' })
        .expect(409);
      const list = await accountant
        .get(`/v1/finance/expenses?from=${today}&to=${today}`)
        .expect(200);
      expect(list.body.totalMinor).toBe(0);
    });
  });

  describe('refunds and bounces', () => {
    it('a partial refund reopens the newest allocation', async () => {
      const r = await accountant
        .post(`/v1/fees/payments/${ids.cashPayment}/refunds`, {
          amountMinor: 20000,
          method: 'manual',
          reason: 'Overcharged transport',
          idempotencyKey: 'refund-0001',
        })
        .expect(201);
      expect(r.body.status).toBe('succeeded');
      await accountant
        .post(`/v1/fees/payments/${ids.cashPayment}/refunds`, {
          amountMinor: 20000,
          method: 'manual',
          reason: 'Overcharged transport',
          idempotencyKey: 'refund-0001',
        })
        .expect(201);
      const s = await fees(accountant, school.child);
      expect(s.body.totals.outstandingMinor).toBe(20000);
      expect(s.body.invoices[0].status).toBe('partly_paid');
      await accountant
        .post(`/v1/fees/payments/${ids.cashPayment}/refunds`, {
          amountMinor: 999999,
          method: 'manual',
          reason: 'x',
          idempotencyKey: 'refund-0002',
        })
        .expect(400);
    });

    it('a bounced cheque reopens the invoice and adds the bounce charge', async () => {
      await owner
        .post(`/v1/fees/students/${school.northStudent}/invoices`, {
          headId: ids.tuition,
          title: 'Library',
          amountMinor: 10000,
          dueOn: today,
        })
        .expect(201);
      const p = await owner
        .post(`/v1/fees/students/${school.northStudent}/payments`, {
          amountMinor: 10000,
          method: 'cheque',
          reference: 'CHQ-0001',
          idempotencyKey: 'north-cheque-1',
        })
        .expect(201);
      await owner
        .post(`/v1/fees/payments/${p.body.paymentId}/bounce`, { chargeMinor: 500 })
        .expect(201);
      await owner
        .post(`/v1/fees/payments/${p.body.paymentId}/bounce`, { chargeMinor: 500 })
        .expect(409);
      const s = await fees(owner, school.northStudent);
      expect(s.body.totals.outstandingMinor).toBe(10500);
      expect(s.body.payments[0].status).toBe('bounced');
    });
  });

  describe('the ledger', () => {
    it('balances, and the database refuses edits and unbalanced entries', async () => {
      const tb = await accountant
        .get(`/v1/finance/trial-balance?from=${addDays(today, -60)}&to=${addDays(today, 30)}`)
        .expect(200);
      expect(tb.body.totals.debitMinor).toBe(tb.body.totals.creditMinor);
      const closing = (key: string) =>
        tb.body.accounts.find((a: { key: string }) => a.key === key)?.closingMinor;
      expect(closing('platform_balance')).toBe(
        (await owner.get('/v1/finance/platform-balance').expect(200)).body.balanceMinor,
      );
      await expect(
        db((trx) => trx.updateTable('app.ledger_posting').set({ amount_minor: 0 }).execute()),
      ).rejects.toThrow(/permission denied/);
      await expect(
        db(async (trx) => {
          const e = await trx
            .insertInto('app.ledger_entry')
            .values({
              tenant_id: school.tenantId,
              kind: 'manual',
              occurred_on: today,
              memo: 'bad',
              idempotency_key: 'bad-1',
            })
            .returning('id')
            .executeTakeFirstOrThrow();
          const acct = await trx
            .selectFrom('app.ledger_account')
            .select('id')
            .where('key', '=', 'cash')
            .executeTakeFirstOrThrow();
          await trx
            .insertInto('app.ledger_posting')
            .values([
              {
                tenant_id: school.tenantId,
                entry_id: e.id,
                account_id: acct.id,
                amount_minor: 100,
                currency: 'INR',
              },
            ])
            .execute();
        }),
      ).rejects.toThrow();
    });

    it('exports the journal as CSV, xlsx and Tally XML', async () => {
      const q = `from=${addDays(today, -60)}&to=${addDays(today, 30)}`;
      const csv = await accountant
        .get(`/v1/finance/export?kind=journal&format=csv&${q}`)
        .expect(200);
      expect(csv.text).toContain('Fees receivable');
      const xlsx = await accountant
        .get(`/v1/finance/export?kind=payments&format=xlsx&${q}`)
        .expect(200);
      expect(xlsx.headers['content-type']).toContain('spreadsheetml');
      const tally = await accountant
        .get(`/v1/finance/export?kind=journal&format=tally&${q}`)
        .expect(200);
      expect(tally.text).toContain('<ENVELOPE>');
      expect(tally.text).toContain('VCHTYPE="Receipt"');
      const dues = await accountant.get('/v1/fees/reports/dues').expect(200);
      expect(dues.body.classes.length).toBeGreaterThan(0);
      const defaulters = await owner.get('/v1/fees/reports/defaulters').expect(200);
      expect(
        defaulters.body.defaulters.map((d: { studentName: string }) => d.studentName),
      ).toContain('Aarav (child)');
    });
  });
});
