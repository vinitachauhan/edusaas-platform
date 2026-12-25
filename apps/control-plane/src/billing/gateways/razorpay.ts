import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@edusaas/http';
import {
  type ChargeRequest,
  type ChargeResult,
  type CheckoutRequest,
  type CheckoutResult,
  type GatewayEvent,
  header,
  type MethodHint,
  type PaymentGateway,
  WebhookSignatureError,
} from './gateway';

/** Mandate ceilings per method, in paise (the most one renewal may debit). */
const MAX_AMOUNT: Record<MethodHint, bigint> = {
  upi: 1_00_000_00n, // ₹1,00,000
  card: 10_00_000_00n, // ₹10,00,000
  emandate: 1_00_00_000_00n, // ₹1 crore
};

interface RazorpayPayment {
  id: string;
  amount: number;
  currency: string;
  status: string;
  method?: string;
  order_id?: string | null;
  invoice_id?: string | null;
  token_id?: string | null;
  customer_id?: string | null;
  card?: { network?: string; last4?: string } | null;
  vpa?: string | null;
  bank?: string | null;
  notes?: Record<string, string> | unknown[];
  error_description?: string | null;
  error_reason?: string | null;
}

/**
 * Razorpay (D9): a registration link sets up UPI AutoPay, a card mandate or an
 * e-mandate (net banking) and takes the first payment; renewals debit the saved
 * token with payments/create/recurring. Webhooks: HMAC-SHA256 of the raw body.
 * Not yet exercised against a live Razorpay account (ADR 0005 §2).
 */
export class RazorpayGateway implements PaymentGateway {
  readonly name = 'razorpay' as const;

  constructor(
    private readonly keyId: string,
    private readonly keySecret: string,
    private readonly webhookSecret: string,
    private readonly baseUrl = 'https://api.razorpay.com/v1',
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(503, 'gateway_unavailable', 'Razorpay could not be reached');
    }
    const json = (await res.json().catch(() => ({}))) as T & {
      error?: { code?: string; description?: string };
    };
    if (!res.ok)
      throw new AppError(
        502,
        'gateway_error',
        `Razorpay: ${json.error?.description ?? res.status}`,
        {
          code: json.error?.code,
        },
      );
    return json;
  }

  private async ensureCustomer(c: CheckoutRequest['customer']): Promise<string> {
    if (c.customerRef) return c.customerRef;
    const r = await this.call<{ id: string }>('POST', '/customers', {
      name: c.name.slice(0, 50),
      email: c.email ?? undefined,
      contact: c.phone ?? undefined,
      fail_existing: '0',
      notes: { tenant_id: c.tenantId },
    });
    return r.id;
  }

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    if (req.currency !== 'INR')
      throw new AppError(400, 'currency_not_supported', 'Razorpay charges in INR');
    const customerRef = await this.ensureCustomer(req.customer);
    const method = req.methodHint ?? 'upi';
    const ceiling = MAX_AMOUNT[method];
    const maxAmount = req.amountMinor * 3n > ceiling ? ceiling : req.amountMinor * 3n;
    const link = await this.call<{ id: string; short_url: string }>(
      'POST',
      '/subscription_registration/auth_links',
      {
        customer: {
          name: req.customer.name.slice(0, 50),
          email: req.customer.email ?? undefined,
          contact: req.customer.phone ?? undefined,
        },
        type: 'link',
        amount: Number(req.amountMinor),
        currency: 'INR',
        description: req.description.slice(0, 255),
        subscription_registration: {
          method,
          max_amount: Number(maxAmount),
          expire_at: Math.floor(Date.now() / 1000) + 10 * 365 * 86_400,
        },
        receipt: req.checkoutId.replace(/-/g, '').slice(0, 40),
        sms_notify: 0,
        email_notify: 0,
        notes: {
          invoice_id: req.invoiceId,
          checkout_id: req.checkoutId,
          tenant_id: req.customer.tenantId,
        },
      },
    );
    return { url: link.short_url, gatewayRef: link.id, customerRef };
  }

  async chargeSaved(req: ChargeRequest): Promise<ChargeResult> {
    if (!req.method.customerRef)
      return { status: 'failed', gatewayRef: null, reason: 'mandate_incomplete' };
    const notes = { invoice_id: req.invoiceId, attempt: String(req.attempt) };
    const order = await this.call<{ id: string }>('POST', '/orders', {
      amount: Number(req.amountMinor),
      currency: req.currency,
      receipt: req.idempotencyKey.slice(0, 40),
      payment_capture: 1,
      notes,
    });
    try {
      await this.call('POST', '/payments/create/recurring', {
        email: req.customer.email ?? undefined,
        contact: req.customer.phone ?? undefined,
        amount: Number(req.amountMinor),
        currency: req.currency,
        order_id: order.id,
        customer_id: req.method.customerRef,
        token: req.method.mandateRef,
        recurring: '1',
        description: req.description.slice(0, 255),
        notes,
      });
    } catch (e) {
      return { status: 'failed', gatewayRef: order.id, reason: (e as Error).message };
    }
    // Mandate debits settle asynchronously: payment.captured or payment.failed follows.
    return { status: 'pending', gatewayRef: order.id };
  }

  async refund(
    paymentRef: string,
    amountMinor: bigint,
    _currency: string,
    idempotencyKey: string,
  ): Promise<string> {
    const r = await this.call<{ id: string }>('POST', `/payments/${paymentRef}/refund`, {
      amount: Number(amountMinor),
      speed: 'normal',
      receipt: idempotencyKey.slice(0, 40),
    });
    return r.id;
  }

  static sign(rawBody: Buffer | string, secret: string): string {
    return createHmac('sha256', secret).update(rawBody).digest('hex');
  }

  async parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<GatewayEvent> {
    const given = header(headers, 'x-razorpay-signature') ?? '';
    const expected = RazorpayGateway.sign(rawBody, this.webhookSecret);
    if (
      given.length !== expected.length ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(expected))
    )
      throw new WebhookSignatureError('Bad Razorpay signature');
    const body = JSON.parse(rawBody.toString('utf8')) as {
      event: string;
      payload?: { payment?: { entity: RazorpayPayment } };
    };
    const eventId =
      header(headers, 'x-razorpay-event-id') ??
      `${body.event}:${body.payload?.payment?.entity.id ?? ''}`;
    const p = body.payload?.payment?.entity;
    if (!p || (body.event !== 'payment.captured' && body.event !== 'payment.failed'))
      return { kind: 'ignored', eventId, type: body.event };
    const notes = Array.isArray(p.notes) ? {} : (p.notes ?? {});
    const refs = [p.order_id, p.invoice_id].filter((r): r is string => !!r);
    if (body.event === 'payment.failed')
      return {
        kind: 'payment.failed',
        eventId,
        invoiceId: notes.invoice_id ?? null,
        checkoutId: notes.checkout_id ?? null,
        refs,
        paymentRef: p.id,
        reason: p.error_description ?? p.error_reason ?? 'payment_failed',
      };
    const label =
      p.method === 'upi'
        ? `UPI AutoPay${p.vpa ? ` (${p.vpa})` : ''}`
        : p.method === 'card'
          ? `Card${p.card?.network ? ` ${p.card.network}` : ''}${p.card?.last4 ? ` •••• ${p.card.last4}` : ''}`
          : p.method === 'emandate' || p.method === 'nach'
            ? `Bank mandate${p.bank ? ` (${p.bank})` : ''}`
            : (p.method ?? 'Razorpay');
    return {
      kind: 'payment.succeeded',
      eventId,
      invoiceId: notes.invoice_id ?? null,
      checkoutId: notes.checkout_id ?? null,
      refs,
      paymentRef: p.id,
      amountMinor: BigInt(p.amount),
      currency: p.currency,
      method: p.token_id
        ? {
            kind: p.method ?? 'mandate',
            label,
            mandateRef: p.token_id,
            customerRef: p.customer_id ?? null,
          }
        : null,
    };
  }
}
