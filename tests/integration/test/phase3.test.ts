import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RazorpayGateway } from '../../../apps/control-plane/src/billing/gateways/razorpay';
import { StripeGateway, StripeTax } from '../../../apps/control-plane/src/billing/gateways/stripe';
import { InvoiceService } from '../../../apps/control-plane/src/billing/invoices.service';
import { currentTotp } from '../../../apps/api/src/identity/totp';
import {
  api,
  createStaff,
  type Region,
  regionSession,
  type staffApi,
  staffLogin,
  startWorld,
  type World,
} from '../src/harness';

type Console = ReturnType<typeof staffApi>;

const RZP_WEBHOOK_SECRET = 'rzp-webhook-secret-for-tests';
const STRIPE_WEBHOOK_SECRET = 'whsec_tests_only';
const RETURN_URL = 'http://localhost:3000/billing';

/**
 * A stand-in for the Razorpay and Stripe REST APIs on localhost, so the real
 * adapters run end to end (requests, idempotency keys, signed webhooks) without a
 * network. Tests flip `decline` to make the next off-session charge fail.
 */
class FakeGatewayApi {
  server!: Server;
  url = '';
  decline = { razorpay: false, stripe: false };
  /** Notes / metadata the adapters attached, keyed by the gateway object id. */
  readonly notes = new Map<string, Record<string, string>>();
  readonly calls: string[] = [];
  private seq = 0;

  async start() {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    const { port } = this.server.address() as { port: number };
    this.url = `http://127.0.0.1:${port}`;
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  private id(prefix: string) {
    return `${prefix}_${++this.seq}`;
  }

  private async body(req: IncomingMessage): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString('utf8');
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const raw = await this.body(req);
    const path = req.url ?? '';
    this.calls.push(`${req.method} ${path}`);
    const send = (status: number, json: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    // ── Razorpay (JSON) ──
    if (path.startsWith('/rzp/')) {
      const b = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      if (path === '/rzp/customers') return send(200, { id: this.id('cust') });
      if (path === '/rzp/subscription_registration/auth_links') {
        const id = this.id('inv');
        this.notes.set(id, b.notes as Record<string, string>);
        return send(200, { id, short_url: `https://rzp.io/i/${id}` });
      }
      if (path === '/rzp/orders') {
        const id = this.id('order');
        this.notes.set(id, b.notes as Record<string, string>);
        return send(200, { id });
      }
      if (path === '/rzp/payments/create/recurring') {
        if (this.decline.razorpay)
          return send(400, {
            error: { code: 'BAD_REQUEST_ERROR', description: 'Payment declined by the bank' },
          });
        return send(200, { razorpay_payment_id: this.id('pay'), razorpay_order_id: b.order_id });
      }
    }
    // ── Stripe (form-encoded) ──
    if (path.startsWith('/stripe/')) {
      const f = new URLSearchParams(raw);
      if (path === '/stripe/customers') return send(200, { id: this.id('cus') });
      if (path === '/stripe/checkout/sessions') {
        const id = this.id('cs');
        this.notes.set(id, {
          invoice_id: f.get('payment_intent_data[metadata][invoice_id]') ?? '',
          checkout_id: f.get('payment_intent_data[metadata][checkout_id]') ?? '',
          amount: f.get('line_items[0][price_data][unit_amount]') ?? '',
        });
        return send(200, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
      }
      if (path === '/stripe/payment_intents') {
        if (this.decline.stripe)
          return send(402, {
            error: {
              code: 'card_declined',
              decline_code: 'insufficient_funds',
              payment_intent: { id: this.id('pi') },
            },
          });
        return send(200, {
          id: this.id('pi'),
          status: 'succeeded',
          amount: Number(f.get('amount')),
          currency: f.get('currency'),
        });
      }
      if (path.startsWith('/stripe/payment_methods/'))
        return send(200, { type: 'card', card: { brand: 'visa', last4: '4242' } });
      if (path === '/stripe/tax/calculations') {
        const amount = Number(f.get('line_items[0][amount]'));
        const tax = Math.round(amount * 0.08875);
        return send(200, {
          id: this.id('taxcalc'),
          tax_amount_exclusive: tax,
          tax_breakdown: [
            {
              amount: tax,
              tax_rate_details: {
                display_name: 'Sales Tax',
                percentage_decimal: '8.875',
                state: 'NY',
              },
            },
          ],
        });
      }
      if (path === '/stripe/tax/transactions/create_from_calculation')
        return send(200, { id: this.id('taxtx') });
    }
    send(404, { error: { code: 'not_found', description: `No fake for ${req.method} ${path}` } });
  }
}

describe('Phase 3: billing, entitlements and signup', () => {
  let world: World;
  let fake: FakeGatewayApi;
  let admin: Console;

  beforeAll(async () => {
    fake = new FakeGatewayApi();
    await fake.start();
    world = await startWorld({
      gateways: {
        razorpay: new RazorpayGateway(
          'rzp_test_key',
          'rzp_test_secret',
          RZP_WEBHOOK_SECRET,
          `${fake.url}/rzp`,
        ),
        stripe: new StripeGateway('sk_test_key', STRIPE_WEBHOOK_SECRET, `${fake.url}/stripe`),
        tax: new StripeTax('sk_test_key', `${fake.url}/stripe`),
      },
    });
    admin = await staffLogin(world, await createStaff(world, 'root@edusaas.test', ['super_admin']));

    // Super Admin sets USD slabs (both cycles) and imports today's rates.
    for (const cycle of ['monthly', 'annual'] as const) {
      const m = cycle === 'monthly' ? 1 : 10;
      await admin
        .post('/v1/billing/plans/growth/prices', {
          cycle,
          slabs: [
            { slabMin: 0, slabMax: 100, unitUsdMinor: String(150 * m) },
            { slabMin: 101, slabMax: 500, unitUsdMinor: String(120 * m) },
            { slabMin: 501, slabMax: 2000, unitUsdMinor: String(100 * m) },
            { slabMin: 2001, slabMax: 5000, unitUsdMinor: String(80 * m) },
            { slabMin: 5001, slabMax: null, unitUsdMinor: null },
          ],
        })
        .expect(200);
    }
    const fx = await admin.post('/v1/billing/fx/import').expect(200);
    expect(fx.body.imported).toEqual(['INR']);
  });
  afterAll(async () => {
    await world?.close();
    await fake?.stop();
  });

  const control = () => world.control.db.owner;
  const sub = (tenantId: string) =>
    control()
      .selectFrom('platform.subscription')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow();
  const regionTenant = (region: Region, tenantId: string) =>
    world.regions[region].asSystem(tenantId, (trx) =>
      trx
        .selectFrom('app.tenant')
        .select([
          'subscription_state',
          'plan_key',
          'trial_ends_at',
          'limits',
          'entitlements_version',
        ])
        .executeTakeFirstOrThrow(),
    );

  /** Self-serve signup through the edge, then MFA enrolment (the Org Owner role requires it). */
  async function signUp(opts: {
    identifier: string;
    country: 'IN' | 'US';
    name: string;
    subdomain: string;
    orgType: string;
    timezone: string;
  }) {
    const edge = request(world.edge.url);
    const region: Region = opts.country === 'IN' ? 'in' : 'us';
    const start = await edge
      .post('/v1/signup/start')
      .send({ identifier: opts.identifier, country: opts.country })
      .expect(200);
    expect(start.body.signupId.startsWith(`${region}.`)).toBe(true);
    const msg = world.regions[region].messages.lastTo(opts.identifier);
    expect(msg?.template).toBe('signup_otp');

    // A wrong code is refused and does not create anything.
    await edge
      .post('/v1/signup/complete')
      .send({
        signupId: start.body.signupId,
        code: msg!.params.code === '000000' ? '111111' : '000000',
        country: opts.country,
        organisation: {
          name: opts.name,
          subdomain: opts.subdomain,
          orgType: opts.orgType,
          timezone: opts.timezone,
        },
        owner: { displayName: 'Owner' },
      })
      .expect(400);

    const done = await edge
      .post('/v1/signup/complete')
      .send({
        signupId: start.body.signupId,
        code: msg!.params.code,
        country: opts.country,
        organisation: {
          name: opts.name,
          subdomain: opts.subdomain,
          orgType: opts.orgType,
          timezone: opts.timezone,
        },
        owner: { displayName: 'Owner' },
      })
      .expect(200);
    expect(done.body.status).toBe('signed_in');
    expect(done.body.tenant.region).toBe(region);
    const tenantId: string = done.body.tenant.id;
    const token = await regionSession(
      world,
      { edgeToken: done.body.token, regions: done.body.regions },
      region,
    );
    const regionApi = request(world.regions[region].url);
    const setup = await regionApi
      .post('/v1/me/mfa/totp/setup')
      .set('authorization', `Bearer ${token}`)
      .expect(201);
    await regionApi
      .post('/v1/me/mfa/totp/confirm')
      .set('authorization', `Bearer ${token}`)
      .send({ code: currentTotp(setup.body.secret) })
      .expect(204);
    return { tenantId, region, owner: api(world, region, token, tenantId) };
  }

  function razorpayWebhook(
    event: 'payment.captured' | 'payment.failed',
    p: Record<string, unknown>,
  ) {
    const raw = JSON.stringify({ entity: 'event', event, payload: { payment: { entity: p } } });
    return request(world.control.url)
      .post('/v1/webhooks/razorpay')
      .set('content-type', 'application/json')
      .set('x-razorpay-signature', RazorpayGateway.sign(raw, RZP_WEBHOOK_SECRET))
      .set('x-razorpay-event-id', `evt_${randomUUID()}`)
      .send(raw);
  }

  function stripeWebhook(
    type: string,
    object: Record<string, unknown>,
    secret = STRIPE_WEBHOOK_SECRET,
  ) {
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type, data: { object } });
    return request(world.control.url)
      .post('/v1/webhooks/stripe')
      .set('content-type', 'application/json')
      .set('stripe-signature', StripeGateway.sign(raw, secret, Math.floor(Date.now() / 1000)))
      .send(raw);
  }

  describe('India: sign up, trial, pay in INR through Razorpay, failed renewal and recovery', () => {
    let tenantId: string;
    let owner: ReturnType<typeof api>;
    let firstInvoiceId: string;

    it('signs up through the edge and starts a 21-day trial on the default plan', async () => {
      const s = await signUp({
        identifier: 'owner@sunrise.test',
        country: 'IN',
        name: 'Sunrise Public School',
        subdomain: 'sunrise',
        orgType: 'school',
        timezone: 'Asia/Kolkata',
      });
      tenantId = s.tenantId;
      owner = s.owner;
      const row = await sub(tenantId);
      expect(row.state).toBe('trialing');
      expect(row.plan_key).toBe('growth');
      const days = (row.trial_ends_at!.getTime() - row.created_at.getTime()) / 86_400_000;
      expect(Math.round(days)).toBe(21);
      // Entitlements were pushed to the region.
      const t = await regionTenant('in', tenantId);
      expect(t.subscription_state).toBe('trialing');
      expect(t.plan_key).toBe('growth');
      expect(t.limits).toMatchObject({ branches: 3, students: 3000 });
      const me = await owner.get('/v1/tenant').expect(200);
      expect(me.body.tenant).toMatchObject({ planKey: 'growth', subscriptionState: 'trialing' });
      expect(me.body.tenant.trialEndsAt).toBeTruthy();
    });

    it('quotes in INR at the locked rate with country rounding, and asks for GST details', async () => {
      const o = await owner.get('/v1/billing').expect(200);
      expect(o.body.state ?? o.body.subscription?.state).toBeDefined();
      // No state or GSTIN yet: GST cannot be worked out.
      await owner.post('/v1/billing/quotes', { planKey: 'growth', cycle: 'monthly' }).expect(400);
      // Invalid GSTIN is refused; a valid one (Maharashtra) is saved.
      await owner.post('/v1/billing/account', { gstin: '27AAPFU0939F1ZX' }).expect(400);
      await owner
        .post('/v1/billing/account', {
          legalName: 'Sunrise Education Trust',
          addressLine1: '12 MG Road',
          city: 'Pune',
          stateCode: '27',
          postalCode: '411001',
          gstin: '27AAPFU0939F1ZV',
          billingEmail: 'accounts@sunrise.test',
          billingPhone: '+919876543210',
        })
        .expect(204);
      const q = await owner
        .post('/v1/billing/quotes', { planKey: 'growth', cycle: 'monthly' })
        .expect(201);
      // 100 billed students (plan minimum) × round($1.50 × 83.25 = ₹124.875 → ₹125) = ₹12,500.
      expect(q.body.currency).toBe('INR');
      expect(q.body.students).toBe(100);
      expect(q.body.subtotalMinor).toBe('1250000');
      // Karnataka supplier, Maharashtra customer: IGST 18%.
      expect(q.body.taxMinor).toBe('225000');
      expect(q.body.totalMinor).toBe('1475000');
      expect(q.body.fxRate).toBe('83.25000000');
    });

    it('pays by UPI AutoPay through Razorpay and becomes active with a valid GST invoice', async () => {
      const q = await owner
        .post('/v1/billing/quotes', { planKey: 'growth', cycle: 'monthly' })
        .expect(201);
      const accept = await owner
        .post(`/v1/billing/quotes/${q.body.id}/accept`, {
          returnUrl: RETURN_URL,
          methodHint: 'upi',
        })
        .expect(200);
      expect(accept.body.status).toBe('checkout');
      expect(accept.body.url).toMatch(/^https:\/\/rzp\.io\/i\//);
      firstInvoiceId = accept.body.invoiceId;
      const linkId = accept.body.url.split('/').pop()!;
      const notes = fake.notes.get(linkId)!;
      expect(notes.invoice_id).toBe(firstInvoiceId);

      // A forged webhook is refused.
      await request(world.control.url)
        .post('/v1/webhooks/razorpay')
        .set('content-type', 'application/json')
        .set('x-razorpay-signature', 'deadbeef')
        .send(JSON.stringify({ event: 'payment.captured' }))
        .expect(401);

      const payment = {
        id: 'pay_first_inr',
        amount: 1475000,
        currency: 'INR',
        status: 'captured',
        method: 'upi',
        vpa: 'sunrise@okbank',
        order_id: 'order_first',
        invoice_id: linkId,
        token_id: 'token_upi_1',
        customer_id: 'cust_sunrise',
        notes,
      };
      await razorpayWebhook('payment.captured', payment).expect(200);
      // The same webhook again changes nothing.
      await razorpayWebhook('payment.captured', payment).expect(200);

      const row = await sub(tenantId);
      expect(row.state).toBe('active');
      expect(row.period_fx_rate).toBe('83.25000000');
      expect((await regionTenant('in', tenantId)).subscription_state).toBe('active');

      const inv = await control()
        .selectFrom('platform.invoice')
        .selectAll()
        .where('id', '=', firstInvoiceId)
        .executeTakeFirstOrThrow();
      expect(inv.status).toBe('paid');
      expect(inv.number).toMatch(/^EDS\/\d{4}\/000001$/);
      expect(inv.number!.length).toBeLessThanOrEqual(16);
      expect(inv.place_of_supply).toBe('27');
      expect(inv.fx_rate).toBe('83.25000000');
      expect(inv.fx_rate_id).toBeTruthy();
      expect(inv.customer.gstin).toBe('27AAPFU0939F1ZV');
      const taxes = await control()
        .selectFrom('platform.invoice_tax')
        .selectAll()
        .where('invoice_id', '=', firstInvoiceId)
        .execute();
      expect(taxes.map((t) => [t.kind, t.rate_bp, t.amount_minor])).toEqual([
        ['IGST', 1800, '225000'],
      ]);
      expect(await world.control.app.get(InvoiceService).validate(firstInvoiceId)).toEqual([]);
      const payments = await control()
        .selectFrom('platform.payment')
        .selectAll()
        .where('invoice_id', '=', firstInvoiceId)
        .execute();
      expect(payments).toHaveLength(1);

      // The owner sees the invoice; another tenant's id is not found.
      const view = await owner.get(`/v1/billing/invoices/${firstInvoiceId}`).expect(200);
      expect(view.body.number).toBe(inv.number);
      const method = await control()
        .selectFrom('platform.payment_method')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
      expect(method.label).toContain('UPI AutoPay');
    });

    it('a failed renewal goes past_due, is retried, then read-only with no data lost; paying restores it', async () => {
      // Some school data that must survive.
      await world.regions.in.asSystem(tenantId, async (trx) => {
        const branch = await trx.selectFrom('app.branch').select('id').executeTakeFirstOrThrow();
        const group = await trx
          .insertInto('app.academic_group')
          .values({ tenant_id: tenantId, branch_id: branch.id, kind: 'class', name: 'Class 5' })
          .returning('id')
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('app.student')
          .values(
            ['Asha', 'Ravi', 'Meera'].map((full_name) => ({
              tenant_id: tenantId,
              branch_id: branch.id,
              group_id: group.id,
              full_name,
            })),
          )
          .execute();
      });

      fake.decline.razorpay = true;
      const before = await sub(tenantId);
      world.billing.clock.offsetMs = before.current_period_end!.getTime() - Date.now() + 3_600_000;
      await world.billing.tick();
      let row = await sub(tenantId);
      expect(row.state).toBe('past_due');
      expect(row.next_retry_at).toBeTruthy();
      expect(
        world.billing.messages.sent.some(
          (m) => m.template === 'payment_failed' && m.to === 'accounts@sunrise.test',
        ),
      ).toBe(true);
      expect(
        world.billing.messages.sent.some(
          (m) => m.template === 'payment_failed' && m.channel === 'whatsapp',
        ),
      ).toBe(true);
      // Past due keeps full use.
      expect((await regionTenant('in', tenantId)).subscription_state).toBe('past_due');

      const renewal = await control()
        .selectFrom('platform.invoice')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('kind', '=', 'renewal')
        .executeTakeFirstOrThrow();
      expect(renewal.status).toBe('open');
      expect(renewal.number).toMatch(/\/000002$/);
      expect(await world.control.app.get(InvoiceService).validate(renewal.id)).toEqual([]);

      // Day 1, 3 and 7 retries all fail.
      for (const day of [1, 3, 7]) {
        world.billing.clock.offsetMs =
          before.current_period_end!.getTime() - Date.now() + day * 86_400_000 + 7_200_000;
        await world.billing.tick();
      }
      const attempts = await control()
        .selectFrom('platform.invoice')
        .select('attempt_count')
        .where('id', '=', renewal.id)
        .executeTakeFirstOrThrow();
      expect(attempts.attempt_count).toBe(4);

      // After the grace period (14 days): read-only.
      world.billing.clock.offsetMs =
        before.current_period_end!.getTime() - Date.now() + 15 * 86_400_000;
      await world.billing.tick();
      row = await sub(tenantId);
      expect(row.state).toBe('read_only');
      expect((await regionTenant('in', tenantId)).subscription_state).toBe('read_only');

      // Writes are blocked, reads and billing still work, data is intact.
      const write = await owner.post('/v1/members', {
        identifier: 'teacher@sunrise.test',
        displayName: 'Teacher',
        assignments: [{ roleId: randomUUID(), scope: { type: 'tenant' } }],
      });
      expect(write.status).toBe(403);
      expect(write.body.error.code).toBe('subscription_restricted');
      await owner.get('/v1/members').expect(200);
      const students = await world.regions.in.asSystem(tenantId, (trx) =>
        trx.selectFrom('app.student').select('full_name').execute(),
      );
      expect(students.map((s) => s.full_name).sort()).toEqual(['Asha', 'Meera', 'Ravi']);

      // The owner pays the open invoice (new checkout); Razorpay confirms.
      const o = await owner.get('/v1/billing').expect(200);
      expect(JSON.stringify(o.body)).toContain(renewal.id);
      const pay = await owner
        .post(`/v1/billing/invoices/${renewal.id}/pay`, {
          returnUrl: RETURN_URL,
          methodHint: 'card',
        })
        .expect(200);
      const linkId = pay.body.url.split('/').pop()!;
      fake.decline.razorpay = false;
      await razorpayWebhook('payment.captured', {
        id: 'pay_recovery_inr',
        amount: Number(renewal.total_minor),
        currency: 'INR',
        status: 'captured',
        method: 'card',
        card: { network: 'Visa', last4: '1111' },
        order_id: 'order_recovery',
        invoice_id: linkId,
        token_id: 'token_card_2',
        customer_id: 'cust_sunrise',
        notes: fake.notes.get(linkId),
      }).expect(200);

      row = await sub(tenantId);
      expect(row.state).toBe('active');
      expect(row.read_only_since).toBeNull();
      // Paid within the renewal period: the period runs on from the old end (no gap, no double charge).
      expect(row.current_period_start!.getTime()).toBe(before.current_period_end!.getTime());
      expect((await regionTenant('in', tenantId)).subscription_state).toBe('active');
      const paid = await control()
        .selectFrom('platform.invoice')
        .select(['status', 'fx_rate'])
        .where('id', '=', renewal.id)
        .executeTakeFirstOrThrow();
      expect(paid.status).toBe('paid');
      expect(paid.fx_rate).toBe('83.25000000');
      // Writes work again (the invite is refused for the bogus role, not the subscription).
      const again = await owner.post('/v1/members', {
        identifier: 'teacher@sunrise.test',
        displayName: 'Teacher',
        assignments: [{ roleId: randomUUID(), scope: { type: 'tenant' } }],
      });
      expect(again.body.error?.code).not.toBe('subscription_restricted');
      const studentsAfter = await world.regions.in.asSystem(tenantId, (trx) =>
        trx.selectFrom('app.student').select('id').execute(),
      );
      expect(studentsAfter).toHaveLength(3);
    });

    it('produces a GST report and lets Finance issue a credit note with a proportional tax reversal', async () => {
      // Renewals were issued at the (moved-forward) billing clock: cover both documents.
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const csv = await admin
        .get(`/v1/billing/reports/gst.csv?from=${day(-1)}&to=${day(90)}`)
        .expect(200);
      expect(csv.headers['content-type']).toContain('text/csv');
      const text = csv.text.replace(/^\ufeff/, '');
      const lines = text.trim().split('\r\n');
      expect(lines[0]).toContain('place_of_supply');
      expect(lines.filter((l) => l.startsWith('B2B,'))).toHaveLength(2);
      expect(lines[1]).toContain('INTER');

      const cn = await admin
        .post(`/v1/billing/invoices/${firstInvoiceId}/credit-notes`, {
          taxableMinor: '125000',
          reason: 'Goodwill credit',
          refund: false,
        })
        .expect(201);
      expect(cn.body.number).toMatch(/^ECN\/\d{4}\/000001$/);
      // 10% of the taxable value, with 10% of the IGST.
      expect(cn.body.totalMinor).toBe('147500');
    });
  });

  describe('United States: sign up, pay in USD through Stripe with Stripe Tax, failed renewal and recovery', () => {
    let tenantId: string;
    let owner: ReturnType<typeof api>;

    it('signs up in the US region and pays by card through Stripe Checkout', async () => {
      const s = await signUp({
        identifier: 'owner@maple.test',
        country: 'US',
        name: 'Maple Learning Center',
        subdomain: 'maple',
        orgType: 'coaching',
        timezone: 'America/New_York',
      });
      tenantId = s.tenantId;
      owner = s.owner;
      expect((await sub(tenantId)).state).toBe('trialing');
      const account = await control()
        .selectFrom('platform.billing_account')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
      expect(account).toMatchObject({ region: 'us', currency: 'USD', gateway: 'stripe' });

      await owner
        .post('/v1/billing/account', {
          legalName: 'Maple Learning LLC',
          addressLine1: '1 Main St',
          city: 'Albany',
          stateCode: 'NY',
          postalCode: '12207',
          billingEmail: 'billing@maple.test',
        })
        .expect(204);
      const q = await owner
        .post('/v1/billing/quotes', { planKey: 'growth', cycle: 'monthly' })
        .expect(201);
      expect(q.body.currency).toBe('USD');
      expect(q.body.subtotalMinor).toBe('15000');
      expect(q.body.taxMinor).toBe('1331');
      const accept = await owner
        .post(`/v1/billing/quotes/${q.body.id}/accept`, { returnUrl: RETURN_URL })
        .expect(200);
      expect(accept.body.status).toBe('checkout');
      const sessionId = accept.body.url.split('/').pop()!;
      const meta = fake.notes.get(sessionId)!;
      expect(meta.amount).toBe('16331');

      // Wrong secret: refused.
      await stripeWebhook(
        'payment_intent.succeeded',
        { id: 'pi_x', status: 'succeeded', amount: 1, currency: 'usd' },
        'whsec_wrong',
      ).expect(401);
      await stripeWebhook('payment_intent.succeeded', {
        id: 'pi_first_usd',
        status: 'succeeded',
        amount: 16331,
        amount_received: 16331,
        currency: 'usd',
        customer: 'cus_maple',
        payment_method: 'pm_card_visa',
        metadata: { invoice_id: meta.invoice_id, checkout_id: meta.checkout_id },
      }).expect(200);

      const row = await sub(tenantId);
      expect(row.state).toBe('active');
      expect((await regionTenant('us', tenantId)).subscription_state).toBe('active');
      const inv = await control()
        .selectFrom('platform.invoice')
        .selectAll()
        .where('id', '=', accept.body.invoiceId)
        .executeTakeFirstOrThrow();
      expect(inv).toMatchObject({
        status: 'paid',
        currency: 'USD',
        regime: 'us_sales_tax',
        total_minor: '16331',
      });
      expect(inv.number).toMatch(/^EDSU\//);
      expect(inv.fx_rate).toBe('1.00000000');
      expect(inv.tax_calculation_ref).toMatch(/^taxcalc_/);
      expect(fake.calls).toContain('POST /stripe/tax/transactions/create_from_calculation');
      const method = await control()
        .selectFrom('platform.payment_method')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow();
      expect(method.label).toBe('Card visa •••• 4242');
    });

    it('declined off-session renewal → past_due → read-only → paid → active', async () => {
      fake.decline.stripe = true;
      const before = await sub(tenantId);
      world.billing.clock.offsetMs = before.current_period_end!.getTime() - Date.now() + 3_600_000;
      await world.billing.tick();
      expect((await sub(tenantId)).state).toBe('past_due');
      world.billing.clock.offsetMs =
        before.current_period_end!.getTime() - Date.now() + 15 * 86_400_000;
      await world.billing.tick();
      expect((await sub(tenantId)).state).toBe('read_only');
      expect((await regionTenant('us', tenantId)).subscription_state).toBe('read_only');

      // Finance retries from the console once the card is topped up: the saved card is charged.
      fake.decline.stripe = false;
      const failed = await admin.get('/v1/billing/failed-payments').expect(200);
      const entry = failed.body.find((f: { tenantId: string }) => f.tenantId === tenantId);
      expect(entry.state).toBe('read_only');
      expect(entry.lastFailure.reason).toBe('insufficient_funds');
      const r = await admin.post(`/v1/billing/invoices/${entry.invoice.id}/retry`).expect(200);
      expect(r.body.result).toBe('succeeded');
      expect((await sub(tenantId)).state).toBe('active');
      expect((await regionTenant('us', tenantId)).subscription_state).toBe('active');
    });
  });

  describe('console, entitlements and limits', () => {
    it('staff-created tenants start a trial; demos get complimentary access', async () => {
      const r = await admin
        .post('/v1/tenants', {
          region: 'in',
          name: 'Demo Academy',
          subdomain: 'demo-academy',
          orgType: 'coaching',
          country: 'IN',
          timezone: 'Asia/Kolkata',
          currency: 'INR',
          owner: { identifier: 'owner@demo-academy.test', displayName: 'Demo Owner' },
          isDemo: true,
        })
        .expect(201);
      expect((await sub(r.body.id)).state).toBe('complimentary');
      expect((await regionTenant('in', r.body.id)).subscription_state).toBe('complimentary');
      const panel = await admin.get(`/v1/tenants/${r.body.id}/billing`).expect(200);
      expect(panel.body.grants).toHaveLength(1);
    });

    it('ignores an older entitlements push and holds billing changes while staff have suspended the tenant', async () => {
      const r = await admin
        .post('/v1/tenants', {
          region: 'us',
          name: 'Oak Tutoring',
          subdomain: 'oak',
          orgType: 'tuition',
          country: 'US',
          timezone: 'America/Chicago',
          currency: 'USD',
          owner: { identifier: 'owner@oak.test', displayName: 'Oak Owner' },
        })
        .expect(201);
      const id = r.body.id as string;
      const t = await regionTenant('us', id);
      const internal = request(world.regions.us.url);
      const token = world.apiEnv.us.CONTROL_PLANE_SERVICE_TOKEN;
      const push = (version: number, state: string) =>
        internal
          .post(`/internal/v1/platform/tenants/${id}/entitlements`)
          .set('x-internal-token', token)
          .send({
            version,
            state,
            planKey: 'growth',
            modules: ['core'],
            features: [],
            limits: { students: 1, staff: 1, branches: 1, storage_gb: 1 },
            trialEndsAt: null,
            upgradeRequired: false,
          });
      const stale = await push(Number(t.entitlements_version) - 1, 'read_only').expect(200);
      expect(stale.body.applied).toBe(false);
      expect((await regionTenant('us', id)).subscription_state).toBe('trialing');

      await admin
        .post(`/v1/tenants/${id}/suspend`, { reason: 'Abuse report under review' })
        .expect(200);
      // A billing change while suspended is kept aside...
      await admin
        .post(`/v1/tenants/${id}/billing/trial`, {
          endsAt: new Date(Date.now() - 1000).toISOString(),
        })
        .expect(204);
      expect((await regionTenant('us', id)).subscription_state).toBe('suspended');
      // ...and applied on reactivation.
      const re = await admin
        .post(`/v1/tenants/${id}/reactivate`, { reason: 'Review complete' })
        .expect(200);
      expect(re.body.subscriptionState).toBe('read_only');
    });

    it('exposes analytics in USD and INR', async () => {
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const a = await admin.get(`/v1/billing/analytics?from=${day(-1)}&to=${day(180)}`).expect(200);
      // The shared billing clock has run on past Sunrise's next renewal (a Razorpay debit
      // still awaiting its webhook), so only Maple counts as paying now: $150.00.
      const active = await control()
        .selectFrom('platform.subscription')
        .select('state')
        .where('state', 'in', ['active', 'past_due', 'cancelled'])
        .execute();
      expect(a.body.payingTenants).toBe(active.length);
      expect(a.body.mrr.usdMinor).toBe('15000');
      expect(a.body.mrr.inrMinor).toBe('1248750');
      expect(a.body.arr.usdMinor).toBe('180000');
      // Sunrise, Maple and Oak started trials; Sunrise and Maple bought.
      expect(a.body.trialConversion).toMatchObject({ started: 3, converted: 2 });
      // Revenue: Sunrise's two invoices (₹12,500 each at 83.25) and Maple's two ($150 each).
      expect(a.body.revenue.byOrgType.school.usdMinor).toBe('30030');
      expect(a.body.revenue.byOrgType.coaching.usdMinor).toBe('30000');
      expect(a.body.failedPayments.count).toBeGreaterThanOrEqual(2);
    });
  });
});
