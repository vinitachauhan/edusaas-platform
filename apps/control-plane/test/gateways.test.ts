import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { formEncode, WebhookSignatureError } from '../src/billing/gateways/gateway';
import { RazorpayGateway } from '../src/billing/gateways/razorpay';
import { SIMULATED_SIGNATURE_HEADER, SimulatedGateway } from '../src/billing/gateways/simulated';
import { StripeGateway } from '../src/billing/gateways/stripe';
import { bigintReplacer } from '../src/setup';

describe('Razorpay webhooks', () => {
  const gw = new RazorpayGateway('key', 'secret', 'whsec', 'http://127.0.0.1:1');
  const payment = {
    id: 'pay_1',
    amount: 118000,
    currency: 'INR',
    status: 'captured',
    method: 'upi',
    vpa: 'school@okbank',
    order_id: 'order_1',
    token_id: 'token_1',
    customer_id: 'cust_1',
    notes: { invoice_id: 'inv-uuid', checkout_id: 'co-uuid' },
  };
  const raw = Buffer.from(
    JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: payment } } }),
  );

  it('signs with HMAC-SHA256 of the raw body', () => {
    expect(RazorpayGateway.sign(raw, 'whsec')).toBe(
      createHmac('sha256', 'whsec').update(raw).digest('hex'),
    );
  });

  it('reads a captured payment with its mandate', async () => {
    const e = await gw.parseWebhook(raw, {
      'x-razorpay-signature': RazorpayGateway.sign(raw, 'whsec'),
      'x-razorpay-event-id': 'evt_1',
    });
    expect(e).toMatchObject({
      kind: 'payment.succeeded',
      eventId: 'evt_1',
      invoiceId: 'inv-uuid',
      paymentRef: 'pay_1',
      amountMinor: 118000n,
      method: {
        kind: 'upi',
        label: 'UPI AutoPay (school@okbank)',
        mandateRef: 'token_1',
        customerRef: 'cust_1',
      },
    });
  });

  it('refuses a wrong or missing signature, and a body changed after signing', async () => {
    await expect(gw.parseWebhook(raw, {})).rejects.toBeInstanceOf(WebhookSignatureError);
    await expect(
      gw.parseWebhook(raw, { 'x-razorpay-signature': RazorpayGateway.sign(raw, 'other') }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
    const tampered = Buffer.from(raw.toString().replace('118000', '1'));
    await expect(
      gw.parseWebhook(tampered, { 'x-razorpay-signature': RazorpayGateway.sign(raw, 'whsec') }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('ignores events it does not handle', async () => {
    const other = Buffer.from(JSON.stringify({ event: 'order.paid', payload: {} }));
    const e = await gw.parseWebhook(other, {
      'x-razorpay-signature': RazorpayGateway.sign(other, 'whsec'),
    });
    expect(e.kind).toBe('ignored');
  });
});

describe('Stripe webhooks', () => {
  const now = 1_800_000_000_000;
  const gw = new StripeGateway('sk', 'whsec_test', 'http://127.0.0.1:1', () => now);
  const raw = Buffer.from(
    JSON.stringify({
      id: 'evt_1',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_1',
          status: 'requires_payment_method',
          amount: 5000,
          currency: 'usd',
          metadata: { invoice_id: 'inv' },
          last_payment_error: { decline_code: 'insufficient_funds' },
        },
      },
    }),
  );
  const t = Math.floor(now / 1000);

  it('signs "t.body" and reads the event', async () => {
    const header = StripeGateway.sign(raw, 'whsec_test', t);
    expect(header).toBe(
      `t=${t},v1=${createHmac('sha256', 'whsec_test').update(`${t}.${raw.toString()}`).digest('hex')}`,
    );
    const e = await gw.parseWebhook(raw, { 'stripe-signature': header });
    expect(e).toMatchObject({
      kind: 'payment.failed',
      invoiceId: 'inv',
      paymentRef: 'pi_1',
      reason: 'insufficient_funds',
    });
  });

  it('accepts any matching v1 (secret rotation) and refuses a bad one', async () => {
    const good = StripeGateway.sign(raw, 'whsec_test', t).split('v1=')[1];
    await expect(
      gw.parseWebhook(raw, { 'stripe-signature': `t=${t},v1=${'0'.repeat(64)},v1=${good}` }),
    ).resolves.toMatchObject({ kind: 'payment.failed' });
    await expect(
      gw.parseWebhook(raw, { 'stripe-signature': StripeGateway.sign(raw, 'whsec_other', t) }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });

  it('refuses signatures outside the five-minute tolerance', async () => {
    await expect(
      gw.parseWebhook(raw, { 'stripe-signature': StripeGateway.sign(raw, 'whsec_test', t - 301) }),
    ).rejects.toThrow('too old');
    await expect(
      gw.parseWebhook(raw, { 'stripe-signature': StripeGateway.sign(raw, 'whsec_test', t - 299) }),
    ).resolves.toBeTruthy();
  });
});

describe('simulated gateway', () => {
  const gw = new SimulatedGateway('local-secret-123456', 'http://localhost:4400');

  it('declines saved charges marked to fail and accepts the rest', async () => {
    const base = {
      invoiceId: 'i',
      attempt: 1,
      amountMinor: 100n,
      currency: 'INR',
      description: 'x',
      customer: { tenantId: 't', name: 'n', email: null, phone: null, customerRef: null },
      idempotencyKey: 'k',
    };
    expect(
      (
        await gw.chargeSaved({
          ...base,
          method: { mandateRef: 'm', customerRef: null, simulatedOutcome: 'decline' },
        })
      ).status,
    ).toBe('failed');
    expect(
      (
        await gw.chargeSaved({
          ...base,
          method: { mandateRef: 'm', customerRef: null, simulatedOutcome: 'succeed' },
        })
      ).status,
    ).toBe('succeeded');
  });

  it('verifies its own signature', async () => {
    const raw = JSON.stringify({
      id: 'e',
      type: 'payment.succeeded',
      invoiceId: 'i',
      checkoutId: 'c',
      paymentRef: 'p',
      amountMinor: '100',
      currency: 'INR',
      method: null,
    });
    await expect(
      gw.parseWebhook(Buffer.from(raw), { [SIMULATED_SIGNATURE_HEADER]: gw.sign(raw) }),
    ).resolves.toMatchObject({ kind: 'payment.succeeded', refs: ['sim_checkout_c'] });
    await expect(
      gw.parseWebhook(Buffer.from(raw), { [SIMULATED_SIGNATURE_HEADER]: 'nope' }),
    ).rejects.toBeInstanceOf(WebhookSignatureError);
  });
});

describe('helpers', () => {
  it('form-encodes nested objects and arrays the way Stripe expects', () => {
    expect(formEncode({ a: 1, b: { c: 'x y', d: [{ e: 2 }] }, skip: undefined })).toBe(
      'a=1&b%5Bc%5D=x%20y&b%5Bd%5D%5B0%5D%5Be%5D=2',
    );
  });

  it('serialises bigint money as decimal strings', () => {
    expect(JSON.stringify({ total: 1475000n, n: 1 }, bigintReplacer)).toBe(
      '{"total":"1475000","n":1}',
    );
  });
});
