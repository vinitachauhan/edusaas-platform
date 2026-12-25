import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../common/errors';

/**
 * Fee gateways (ADR 0010 §6). Unlike the platform's subscription gateways (ADR 0005),
 * these act for an organisation: with its own keys (bypass mode) or with the platform's
 * keys and its connected account (platform mode, behind the Q8 flag). Adapters are
 * stateless; credentials come with every call.
 */

export type FeeProvider = 'razorpay' | 'stripe' | 'simulated';

export interface GatewayCreds {
  accountId: string;
  tenantId: string;
  provider: FeeProvider;
  mode: 'own' | 'platform';
  keyId: string | null;
  secret: string | null;
  webhookSecret: string | null;
  connectedAccountId: string | null;
}

export interface PaymentLinkRequest {
  checkoutId: string;
  amountMinor: number;
  /** Platform mode: what the platform keeps (Route commission / Connect application fee). */
  platformFeeMinor: number;
  currency: string;
  description: string;
  customer: { name: string; email: string | null; phone: string | null };
  returnUrl: string;
}

export type FeeGatewayEvent =
  | {
      kind: 'payment.succeeded';
      eventId: string;
      paymentRef: string;
      checkoutId: string | null;
      amountMinor: number;
      currency: string;
      method: 'upi' | 'card' | 'online';
      feeMinor: number;
    }
  | { kind: 'payment.failed'; eventId: string; checkoutId: string | null; reason: string }
  | { kind: 'refund.succeeded' | 'refund.failed'; eventId: string; refundRef: string }
  | {
      kind: 'payout.paid' | 'payout.failed';
      eventId: string;
      payoutRef: string;
      payoutId: string | null;
      reason: string | null;
    }
  | { kind: 'ignored'; eventId: string; type: string };

export interface SettlementItem {
  kind: 'payment' | 'refund' | 'payout' | 'deposit';
  ref: string;
  /** Gross amount of the transaction, positive. */
  amountMinor: number;
  feeMinor: number;
  taxMinor: number;
  notes: Record<string, string>;
}

export interface FeeGateway {
  readonly provider: FeeProvider;
  createPaymentLink(c: GatewayCreds, r: PaymentLinkRequest): Promise<{ url: string; ref: string }>;
  /** Verifies the signature (throws WebhookSignatureError) and reads the event. */
  parseWebhook(
    c: GatewayCreds,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): FeeGatewayEvent;
  /** Everything the gateway settled for this account on a day (UTC date). */
  settlementReport(c: GatewayCreds, date: string): Promise<SettlementItem[]>;
  refund(
    c: GatewayCreds,
    paymentRef: string,
    amountMinor: number,
    idempotencyKey: string,
  ): Promise<{ ref: string; status: 'succeeded' | 'processing' }>;
  payout(
    c: GatewayCreds,
    p: {
      payoutId: string;
      amountMinor: number;
      currency: string;
      payeeName: string;
      payeeAccount: string;
      idempotencyKey: string;
    },
  ): Promise<{ ref: string; status: 'paid' | 'processing' }>;
}

export class WebhookSignatureError extends Error {}

export function header(h: Record<string, string | string[] | undefined>, name: string) {
  const v = h[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

const hmacHex = (secret: string, data: string | Buffer) =>
  createHmac('sha256', secret).update(data).digest('hex');

function sameHex(a: string, b: string) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

const need = (v: string | null, what: string) => {
  if (!v) throw new AppError(409, 'gateway_not_configured', `The gateway account has no ${what}`);
  return v;
};

// ---------------------------------------------------------------- simulated

export const SIMULATED_SIGNATURE_HEADER = 'x-simulated-signature';

/** What the simulated gateway's hosted page sends to the webhook. */
export interface SimulatedEvent {
  id: string;
  type:
    'payment.succeeded' | 'payment.failed' | 'refund.succeeded' | 'payout.paid' | 'payout.failed';
  ref: string;
  checkoutId?: string | null;
  payoutId?: string | null;
  amountMinor?: number;
  currency?: string;
  method?: 'upi' | 'card';
  feeMinor?: number;
  reason?: string;
}

/**
 * Local, development and test gateway. Its hosted page and settlement report live in
 * the API (fees/simulated-gateway.controller.ts) and its books in
 * app.simulated_gateway_txn, so reconciliation compares against records this adapter
 * keeps apart from ours.
 */
export class SimulatedFeeGateway implements FeeGateway {
  readonly provider = 'simulated' as const;

  constructor(
    private readonly publicApiUrl: string,
    private readonly store: {
      settled(c: GatewayCreds, date: string): Promise<SettlementItem[]>;
      record(
        c: GatewayCreds,
        item: SettlementItem & { status?: 'succeeded' | 'failed' },
      ): Promise<void>;
    },
  ) {}

  createPaymentLink(c: GatewayCreds, r: PaymentLinkRequest) {
    return Promise.resolve({
      url: `${this.publicApiUrl}/v1/simulated-fee-gateway/${c.tenantId}/${r.checkoutId}?return=${encodeURIComponent(r.returnUrl)}`,
      ref: `simlink_${r.checkoutId}`,
    });
  }

  static sign(secret: string, body: string) {
    return hmacHex(secret, body);
  }

  parseWebhook(
    c: GatewayCreds,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): FeeGatewayEvent {
    const sig = header(headers, SIMULATED_SIGNATURE_HEADER) ?? '';
    if (!c.webhookSecret || !sameHex(sig, hmacHex(c.webhookSecret, raw)))
      throw new WebhookSignatureError('Bad signature');
    const e = JSON.parse(raw.toString('utf8')) as SimulatedEvent;
    switch (e.type) {
      case 'payment.succeeded':
        return {
          kind: 'payment.succeeded' as const,
          eventId: e.id,
          paymentRef: e.ref,
          checkoutId: e.checkoutId ?? null,
          amountMinor: e.amountMinor ?? 0,
          currency: e.currency ?? '',
          method: e.method ?? 'online',
          feeMinor: e.feeMinor ?? 0,
        };
      case 'payment.failed':
        return {
          kind: 'payment.failed' as const,
          eventId: e.id,
          checkoutId: e.checkoutId ?? null,
          reason: e.reason ?? 'Declined',
        };
      case 'refund.succeeded':
        return { kind: 'refund.succeeded' as const, eventId: e.id, refundRef: e.ref };
      case 'payout.paid':
      case 'payout.failed':
        return {
          kind: e.type,
          eventId: e.id,
          payoutRef: e.ref,
          payoutId: e.payoutId ?? null,
          reason: e.reason ?? null,
        };
      default:
        return {
          kind: 'ignored' as const,
          eventId: e.id,
          type: String((e as { type: unknown }).type),
        };
    }
  }

  settlementReport(c: GatewayCreds, date: string) {
    return this.store.settled(c, date);
  }

  async refund(c: GatewayCreds, paymentRef: string, amountMinor: number, key: string) {
    const ref = `simrfnd_${key.slice(-24)}`;
    await this.store.record(c, {
      kind: 'refund',
      ref,
      amountMinor,
      feeMinor: 0,
      taxMinor: 0,
      notes: { payment: paymentRef },
    });
    return { ref, status: 'succeeded' as const };
  }

  async payout(c: GatewayCreds, p: Parameters<FeeGateway['payout']>[1]) {
    const ref = `simpout_${p.payoutId}`;
    // A payee account containing "fail" is refused, so tests can exercise failures.
    const fails = /fail/i.test(p.payeeAccount);
    await this.store.record(c, {
      kind: 'payout',
      ref,
      amountMinor: p.amountMinor,
      feeMinor: 0,
      taxMinor: 0,
      notes: { payout_id: p.payoutId },
      status: fails ? 'failed' : 'succeeded',
    });
    return { ref, status: 'processing' as const };
  }
}

// ---------------------------------------------------------------- razorpay

interface RzpEntity {
  id: string;
  amount: number;
  currency: string;
  method?: string;
  fee?: number | null;
  notes?: Record<string, string> | unknown[];
  status?: string;
  reference_id?: string | null;
  failure_reason?: string | null;
  error_description?: string | null;
}

/**
 * Razorpay: Payment Links for collection (Route transfers to the linked account in
 * platform mode), refunds, the settlement recon report, and RazorpayX payouts (platform
 * payouts; the payee account is a RazorpayX fund account id). Webhooks are an
 * HMAC-SHA256 of the raw body. Not yet exercised against a live account.
 */
export class RazorpayFeeGateway implements FeeGateway {
  readonly provider = 'razorpay' as const;

  constructor(
    private readonly platform: {
      keyId?: string;
      secret?: string;
      webhookSecret?: string;
      xAccount?: string;
    },
    private readonly baseUrl = 'https://api.razorpay.com/v1',
  ) {}

  private keys(c: GatewayCreds) {
    return c.mode === 'platform'
      ? {
          id: need(this.platform.keyId ?? null, 'platform key'),
          secret: need(this.platform.secret ?? null, 'platform secret'),
        }
      : { id: need(c.keyId, 'key id'), secret: need(c.secret, 'key secret') };
  }

  private async call<T>(
    c: GatewayCreds,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    extra: Record<string, string> = {},
  ): Promise<T> {
    const k = this.keys(c);
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${k.id}:${k.secret}`).toString('base64')}`,
          'content-type': 'application/json',
          ...extra,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(503, 'gateway_unavailable', 'Razorpay could not be reached');
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok)
      throw new AppError(
        502,
        'gateway_error',
        `Razorpay: ${json.error?.description ?? res.status}`,
      );
    return json;
  }

  async createPaymentLink(c: GatewayCreds, r: PaymentLinkRequest) {
    const link = await this.call<{ id: string; short_url: string }>(c, 'POST', '/payment_links', {
      amount: r.amountMinor,
      currency: r.currency,
      description: r.description.slice(0, 2048),
      reference_id: r.checkoutId,
      customer: {
        name: r.customer.name,
        email: r.customer.email ?? undefined,
        contact: r.customer.phone ?? undefined,
      },
      notify: { sms: false, email: false },
      callback_url: r.returnUrl,
      callback_method: 'get',
      notes: { checkout_id: r.checkoutId, tenant_id: c.tenantId },
      ...(c.mode === 'platform'
        ? {
            options: {
              order: {
                transfers: [
                  {
                    account: need(c.connectedAccountId, 'linked account'),
                    amount: r.amountMinor - r.platformFeeMinor,
                    currency: r.currency,
                    notes: { checkout_id: r.checkoutId },
                  },
                ],
              },
            },
          }
        : {}),
    });
    return { url: link.short_url, ref: link.id };
  }

  parseWebhook(
    c: GatewayCreds,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): FeeGatewayEvent {
    const secret = c.mode === 'platform' ? this.platform.webhookSecret : c.webhookSecret;
    const sig = header(headers, 'x-razorpay-signature') ?? '';
    if (!secret || !sameHex(sig, hmacHex(secret, raw)))
      throw new WebhookSignatureError('Bad signature');
    const body = JSON.parse(raw.toString('utf8')) as {
      event: string;
      payload: Record<string, { entity: RzpEntity }>;
    };
    const eventId =
      header(headers, 'x-razorpay-event-id') ?? `${body.event}:${hmacHex('id', raw).slice(0, 32)}`;
    const notes = (e?: RzpEntity) =>
      (e && !Array.isArray(e.notes) ? (e.notes ?? {}) : {}) as Record<string, string>;
    const pay = body.payload.payment?.entity;
    if (body.event === 'payment.captured' && pay)
      return {
        kind: 'payment.succeeded',
        eventId,
        paymentRef: pay.id,
        checkoutId: notes(pay).checkout_id ?? null,
        amountMinor: pay.amount,
        currency: pay.currency,
        method: pay.method === 'upi' ? 'upi' : pay.method === 'card' ? 'card' : 'online',
        feeMinor: pay.fee ?? 0,
      };
    if (body.event === 'payment.failed' && pay)
      return {
        kind: 'payment.failed',
        eventId,
        checkoutId: notes(pay).checkout_id ?? null,
        reason: pay.error_description ?? 'Failed',
      };
    const refund = body.payload.refund?.entity;
    if ((body.event === 'refund.processed' || body.event === 'refund.failed') && refund)
      return {
        kind: body.event === 'refund.processed' ? 'refund.succeeded' : 'refund.failed',
        eventId,
        refundRef: refund.id,
      };
    const payout = body.payload.payout?.entity;
    if (
      (body.event === 'payout.processed' ||
        body.event === 'payout.failed' ||
        body.event === 'payout.reversed') &&
      payout
    )
      return {
        kind: body.event === 'payout.processed' ? 'payout.paid' : 'payout.failed',
        eventId,
        payoutRef: payout.id,
        payoutId: payout.reference_id ?? null,
        reason: payout.failure_reason ?? null,
      };
    return { kind: 'ignored', eventId, type: body.event };
  }

  async settlementReport(c: GatewayCreds, date: string): Promise<SettlementItem[]> {
    const [y, m, d] = date.split('-').map(Number);
    const out: SettlementItem[] = [];
    for (let skip = 0; ; skip += 1000) {
      const page = await this.call<{
        items: {
          entity_type: string;
          entity_id: string;
          amount: number;
          fee: number | null;
          tax: number | null;
          notes?: Record<string, string> | string | null;
        }[];
      }>(
        c,
        'GET',
        `/settlements/recon/combined?year=${y}&month=${m}&day=${d}&count=1000&skip=${skip}`,
      );
      for (const i of page.items) {
        if (i.entity_type !== 'payment' && i.entity_type !== 'refund') continue;
        const notes =
          typeof i.notes === 'string'
            ? (JSON.parse(i.notes || '{}') as Record<string, string>)
            : (i.notes ?? {});
        out.push({
          kind: i.entity_type,
          ref: i.entity_id,
          amountMinor: Math.abs(i.amount),
          feeMinor: i.fee ?? 0,
          taxMinor: i.tax ?? 0,
          notes,
        });
      }
      if (page.items.length < 1000) return out;
    }
  }

  async refund(c: GatewayCreds, paymentRef: string, amountMinor: number, key: string) {
    const r = await this.call<{ id: string; status: string }>(
      c,
      'POST',
      `/payments/${encodeURIComponent(paymentRef)}/refund`,
      { amount: amountMinor, receipt: key.slice(0, 40), notes: { idempotency_key: key } },
      { 'X-Razorpay-Idempotency': key },
    );
    return {
      ref: r.id,
      status: r.status === 'processed' ? ('succeeded' as const) : ('processing' as const),
    };
  }

  async payout(c: GatewayCreds, p: Parameters<FeeGateway['payout']>[1]) {
    const r = await this.call<{ id: string; status: string }>(
      c,
      'POST',
      '/payouts',
      {
        account_number: need(this.platform.xAccount ?? null, 'RazorpayX account'),
        fund_account_id: p.payeeAccount,
        amount: p.amountMinor,
        currency: p.currency,
        mode: 'IMPS',
        purpose: 'payout',
        queue_if_low_balance: false,
        reference_id: p.payoutId,
        narration: p.payeeName.slice(0, 30),
      },
      { 'X-Payout-Idempotency': p.idempotencyKey },
    );
    return {
      ref: r.id,
      status: r.status === 'processed' ? ('paid' as const) : ('processing' as const),
    };
  }
}

// ---------------------------------------------------------------- stripe

const form = (o: Record<string, string | number | undefined>) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');

/**
 * Stripe: Checkout Sessions for collection (a destination charge with an application
 * fee in platform mode), refunds, balance transactions as the settlement report, and
 * transfers to a connected account for platform payouts. Webhooks use the
 * Stripe-Signature scheme. Not yet exercised against a live account.
 */
export class StripeFeeGateway implements FeeGateway {
  readonly provider = 'stripe' as const;

  constructor(
    private readonly platform: { secret?: string; webhookSecret?: string },
    private readonly baseUrl = 'https://api.stripe.com/v1',
  ) {}

  private async call<T>(
    c: GatewayCreds,
    method: 'GET' | 'POST',
    path: string,
    body?: string,
    idempotencyKey?: string,
  ): Promise<T> {
    const key =
      c.mode === 'platform'
        ? need(this.platform.secret ?? null, 'platform secret')
        : need(c.secret, 'secret key');
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          'content-type': 'application/x-www-form-urlencoded',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(503, 'gateway_unavailable', 'Stripe could not be reached');
    }
    const json = (await res.json().catch(() => ({}))) as T & { error?: { message?: string } };
    if (!res.ok)
      throw new AppError(502, 'gateway_error', `Stripe: ${json.error?.message ?? res.status}`);
    return json;
  }

  async createPaymentLink(c: GatewayCreds, r: PaymentLinkRequest) {
    const s = await this.call<{ id: string; url: string }>(
      c,
      'POST',
      '/checkout/sessions',
      form({
        mode: 'payment',
        success_url: r.returnUrl,
        cancel_url: r.returnUrl,
        client_reference_id: r.checkoutId,
        customer_email: r.customer.email ?? undefined,
        'line_items[0][quantity]': 1,
        'line_items[0][price_data][currency]': r.currency.toLowerCase(),
        'line_items[0][price_data][unit_amount]': r.amountMinor,
        'line_items[0][price_data][product_data][name]': r.description.slice(0, 250),
        'metadata[checkout_id]': r.checkoutId,
        'payment_intent_data[metadata][checkout_id]': r.checkoutId,
        ...(c.mode === 'platform'
          ? {
              'payment_intent_data[application_fee_amount]': r.platformFeeMinor || undefined,
              'payment_intent_data[transfer_data][destination]': need(
                c.connectedAccountId,
                'connected account',
              ),
            }
          : {}),
      }),
      `checkout:${r.checkoutId}`,
    );
    return { url: s.url, ref: s.id };
  }

  parseWebhook(
    c: GatewayCreds,
    raw: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): FeeGatewayEvent {
    const secret = c.mode === 'platform' ? this.platform.webhookSecret : c.webhookSecret;
    const sig = header(headers, 'stripe-signature') ?? '';
    const parts = Object.fromEntries(sig.split(',').map((p) => p.split('=') as [string, string]));
    const t = parts.t;
    const v1 = sig
      .split(',')
      .filter((p) => p.startsWith('v1='))
      .map((p) => p.slice(3));
    if (!secret || !t || Math.abs(Date.now() / 1000 - Number(t)) > 300)
      throw new WebhookSignatureError('Bad signature');
    const expected = hmacHex(secret, `${t}.${raw.toString('utf8')}`);
    if (!v1.some((s) => sameHex(s, expected))) throw new WebhookSignatureError('Bad signature');
    const e = JSON.parse(raw.toString('utf8')) as {
      id: string;
      type: string;
      data: { object: Record<string, unknown> };
    };
    const o = e.data.object;
    const meta = (o.metadata ?? {}) as Record<string, string>;
    if (e.type === 'checkout.session.completed' && o.payment_status === 'paid')
      return {
        kind: 'payment.succeeded',
        eventId: e.id,
        paymentRef: String(o.payment_intent),
        checkoutId: meta.checkout_id ?? (o.client_reference_id as string | null) ?? null,
        amountMinor: Number(o.amount_total),
        currency: String(o.currency).toUpperCase(),
        method: 'card',
        feeMinor: 0,
      };
    if (e.type === 'payment_intent.payment_failed')
      return {
        kind: 'payment.failed',
        eventId: e.id,
        checkoutId: meta.checkout_id ?? null,
        reason: 'Declined',
      };
    if (e.type === 'refund.updated' || e.type === 'refund.created') {
      if (o.status === 'succeeded')
        return { kind: 'refund.succeeded', eventId: e.id, refundRef: String(o.id) };
      if (o.status === 'failed')
        return { kind: 'refund.failed', eventId: e.id, refundRef: String(o.id) };
    }
    if (e.type === 'transfer.reversed')
      return {
        kind: 'payout.failed',
        eventId: e.id,
        payoutRef: String(o.id),
        payoutId: meta.payout_id ?? null,
        reason: 'Reversed',
      };
    return { kind: 'ignored', eventId: e.id, type: e.type };
  }

  async settlementReport(c: GatewayCreds, date: string): Promise<SettlementItem[]> {
    const from = Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000);
    const out: SettlementItem[] = [];
    let after: string | undefined;
    for (;;) {
      const page = await this.call<{
        data: {
          id: string;
          type: string;
          amount: number;
          fee: number;
          source:
            { id: string; payment_intent?: string; metadata?: Record<string, string> } | string;
        }[];
        has_more: boolean;
      }>(
        c,
        'GET',
        `/balance_transactions?limit=100&created[gte]=${from}&created[lt]=${from + 86_400}&expand[]=data.source${after ? `&starting_after=${after}` : ''}`,
      );
      for (const b of page.data) {
        const src = typeof b.source === 'string' ? { id: b.source } : b.source;
        if (b.type === 'charge' || b.type === 'payment')
          out.push({
            kind: 'payment',
            ref: src.payment_intent ?? src.id,
            amountMinor: b.amount,
            feeMinor: b.fee,
            taxMinor: 0,
            notes: src.metadata ?? {},
          });
        else if (b.type === 'refund')
          out.push({
            kind: 'refund',
            ref: src.id,
            amountMinor: Math.abs(b.amount),
            feeMinor: b.fee,
            taxMinor: 0,
            notes: {},
          });
      }
      if (!page.has_more || !page.data.length) return out;
      after = page.data[page.data.length - 1]!.id;
    }
  }

  async refund(c: GatewayCreds, paymentRef: string, amountMinor: number, key: string) {
    const r = await this.call<{ id: string; status: string }>(
      c,
      'POST',
      '/refunds',
      form({
        payment_intent: paymentRef,
        amount: amountMinor,
        ...(c.mode === 'platform' ? { reverse_transfer: 'true' } : {}),
      }),
      key,
    );
    return {
      ref: r.id,
      status: r.status === 'succeeded' ? ('succeeded' as const) : ('processing' as const),
    };
  }

  async payout(c: GatewayCreds, p: Parameters<FeeGateway['payout']>[1]) {
    const r = await this.call<{ id: string }>(
      c,
      'POST',
      '/transfers',
      form({
        amount: p.amountMinor,
        currency: p.currency.toLowerCase(),
        destination: p.payeeAccount,
        'metadata[payout_id]': p.payoutId,
      }),
      p.idempotencyKey,
    );
    return { ref: r.id, status: 'paid' as const };
  }
}

export interface FeeGatewayRegistry {
  get(provider: FeeProvider): FeeGateway;
}

export const FEE_GATEWAYS = Symbol('FEE_GATEWAYS');
