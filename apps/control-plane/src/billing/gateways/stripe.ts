import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '@edusaas/http';
import {
  type ChargeRequest,
  type ChargeResult,
  type CheckoutRequest,
  type CheckoutResult,
  formEncode,
  type GatewayEvent,
  header,
  type PaymentGateway,
  type TaxCalculator,
  type TaxQuote,
  type TaxQuoteRequest,
  WebhookSignatureError,
} from './gateway';

const TOLERANCE_SECONDS = 300;
/** Stripe Tax code: software as a service, business use. */
const SAAS_TAX_CODE = 'txcd_10103001';

interface StripeError {
  error?: {
    code?: string;
    decline_code?: string;
    message?: string;
    payment_intent?: { id: string };
  };
}

class StripeApi {
  constructor(
    private readonly secretKey: string,
    private readonly baseUrl = 'https://api.stripe.com/v1',
  ) {}

  async call<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<{ ok: boolean; status: number; json: T & StripeError }> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.secretKey}`,
          'content-type': 'application/x-www-form-urlencoded',
          ...(idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
        },
        body: body ? formEncode(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new AppError(503, 'gateway_unavailable', 'Stripe could not be reached');
    }
    return {
      ok: res.ok,
      status: res.status,
      json: (await res.json().catch(() => ({}))) as T & StripeError,
    };
  }

  async must<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<T> {
    const r = await this.call<T>(method, path, body, idempotencyKey);
    if (!r.ok)
      throw new AppError(502, 'gateway_error', `Stripe: ${r.json.error?.message ?? r.status}`, {
        code: r.json.error?.code,
      });
    return r.json;
  }
}

interface StripeIntent {
  id: string;
  status: string;
  amount: number;
  amount_received?: number;
  currency: string;
  customer?: string | null;
  payment_method?: string | null;
  metadata?: Record<string, string>;
  last_payment_error?: { code?: string; decline_code?: string; message?: string } | null;
}

/**
 * Stripe (US and other countries): Checkout in payment mode saves the payment method
 * for off-session renewals. Webhooks: `Stripe-Signature: t=…,v1=…`, HMAC-SHA256 of
 * "t.body", five-minute tolerance. Not yet exercised against a live account.
 */
export class StripeGateway implements PaymentGateway {
  readonly name = 'stripe' as const;
  private readonly api: StripeApi;

  constructor(
    secretKey: string,
    private readonly webhookSecret: string,
    baseUrl?: string,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.api = new StripeApi(secretKey, baseUrl);
  }

  private async ensureCustomer(c: CheckoutRequest['customer']): Promise<string> {
    if (c.customerRef) return c.customerRef;
    const r = await this.api.must<{ id: string }>(
      'POST',
      '/customers',
      {
        name: c.name,
        email: c.email ?? undefined,
        phone: c.phone ?? undefined,
        metadata: { tenant_id: c.tenantId },
      },
      `customer-${c.tenantId}`,
    );
    return r.id;
  }

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    const customerRef = await this.ensureCustomer(req.customer);
    const metadata = { invoice_id: req.invoiceId, checkout_id: req.checkoutId };
    const sep = req.returnUrl.includes('?') ? '&' : '?';
    const session = await this.api.must<{ id: string; url: string }>(
      'POST',
      '/checkout/sessions',
      {
        mode: 'payment',
        customer: customerRef,
        client_reference_id: req.checkoutId,
        success_url: `${req.returnUrl}${sep}checkout=success`,
        cancel_url: `${req.returnUrl}${sep}checkout=cancelled`,
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: req.currency.toLowerCase(),
              unit_amount: Number(req.amountMinor),
              product_data: { name: req.description.slice(0, 250) },
            },
          },
        ],
        payment_intent_data: { setup_future_usage: 'off_session', metadata },
        metadata,
      },
      `checkout-${req.checkoutId}`,
    );
    return { url: session.url, gatewayRef: session.id, customerRef };
  }

  async chargeSaved(req: ChargeRequest): Promise<ChargeResult> {
    const r = await this.api.call<StripeIntent>(
      'POST',
      '/payment_intents',
      {
        amount: Number(req.amountMinor),
        currency: req.currency.toLowerCase(),
        customer: req.method.customerRef ?? undefined,
        payment_method: req.method.mandateRef,
        off_session: 'true',
        confirm: 'true',
        description: req.description.slice(0, 250),
        metadata: { invoice_id: req.invoiceId, attempt: String(req.attempt) },
      },
      req.idempotencyKey,
    );
    if (!r.ok) {
      const e = r.json.error;
      return {
        status: 'failed',
        gatewayRef: e?.payment_intent?.id ?? null,
        reason: e?.decline_code ?? e?.code ?? 'charge_failed',
      };
    }
    const pi = r.json;
    if (pi.status === 'succeeded') return { status: 'succeeded', gatewayRef: pi.id };
    if (pi.status === 'processing') return { status: 'pending', gatewayRef: pi.id };
    return {
      status: 'failed',
      gatewayRef: pi.id,
      reason: pi.last_payment_error?.decline_code ?? pi.status,
    };
  }

  async refund(
    paymentRef: string,
    amountMinor: bigint,
    _currency: string,
    idempotencyKey: string,
  ): Promise<string> {
    const r = await this.api.must<{ id: string }>(
      'POST',
      '/refunds',
      { payment_intent: paymentRef, amount: Number(amountMinor) },
      idempotencyKey,
    );
    return r.id;
  }

  static sign(rawBody: Buffer | string, secret: string, timestamp: number): string {
    const sig = createHmac('sha256', secret)
      .update(`${timestamp}.${rawBody.toString()}`)
      .digest('hex');
    return `t=${timestamp},v1=${sig}`;
  }

  async parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<GatewayEvent> {
    const sigHeader = header(headers, 'stripe-signature') ?? '';
    const parts = sigHeader.split(',').map((p) => p.trim().split('='));
    const t = Number(parts.find(([k]) => k === 't')?.[1]);
    const v1s = parts.filter(([k]) => k === 'v1').map(([, v]) => v ?? '');
    if (!Number.isFinite(t) || !v1s.length)
      throw new WebhookSignatureError('Missing Stripe signature');
    if (Math.abs(this.now() / 1000 - t) > TOLERANCE_SECONDS)
      throw new WebhookSignatureError('Stripe signature too old');
    const expected = createHmac('sha256', this.webhookSecret)
      .update(`${t}.${rawBody.toString()}`)
      .digest('hex');
    const ok = v1s.some(
      (v) => v.length === expected.length && timingSafeEqual(Buffer.from(v), Buffer.from(expected)),
    );
    if (!ok) throw new WebhookSignatureError('Bad Stripe signature');

    const event = JSON.parse(rawBody.toString('utf8')) as {
      id: string;
      type: string;
      data: { object: StripeIntent };
    };
    const pi = event.data.object;
    const meta = pi.metadata ?? {};
    if (event.type === 'payment_intent.succeeded') {
      return {
        kind: 'payment.succeeded',
        eventId: event.id,
        invoiceId: meta.invoice_id ?? null,
        checkoutId: meta.checkout_id ?? null,
        refs: [pi.id],
        paymentRef: pi.id,
        amountMinor: BigInt(pi.amount_received ?? pi.amount),
        currency: pi.currency.toUpperCase(),
        method: pi.payment_method
          ? {
              kind: 'card',
              label: await this.methodLabel(pi.payment_method),
              mandateRef: pi.payment_method,
              customerRef: pi.customer ?? null,
            }
          : null,
      };
    }
    if (event.type === 'payment_intent.payment_failed') {
      return {
        kind: 'payment.failed',
        eventId: event.id,
        invoiceId: meta.invoice_id ?? null,
        checkoutId: meta.checkout_id ?? null,
        refs: [pi.id],
        paymentRef: pi.id,
        reason:
          pi.last_payment_error?.decline_code ?? pi.last_payment_error?.code ?? 'payment_failed',
      };
    }
    return { kind: 'ignored', eventId: event.id, type: event.type };
  }

  private async methodLabel(paymentMethodId: string): Promise<string> {
    const r = await this.api
      .call<{
        type?: string;
        card?: { brand?: string; last4?: string };
        us_bank_account?: { bank_name?: string; last4?: string };
      }>('GET', `/payment_methods/${paymentMethodId}`)
      .catch(() => null);
    const pm = r?.ok ? r.json : null;
    if (pm?.card)
      return `Card ${pm.card.brand ?? ''} •••• ${pm.card.last4 ?? ''}`.replace(/\s+/g, ' ');
    if (pm?.us_bank_account) return `Bank account •••• ${pm.us_bank_account.last4 ?? ''}`;
    return 'Card';
  }
}

/** Stripe Tax for US sales tax (us_sales_tax regime). */
export class StripeTax implements TaxCalculator {
  private readonly api: StripeApi;

  constructor(secretKey: string, baseUrl?: string) {
    this.api = new StripeApi(secretKey, baseUrl);
  }

  async calculate(req: TaxQuoteRequest): Promise<TaxQuote> {
    const r = await this.api.must<{
      id: string;
      tax_amount_exclusive: number;
      tax_breakdown?: Array<{
        amount: number;
        tax_rate_details?: { display_name?: string; percentage_decimal?: string; state?: string };
      }>;
    }>('POST', '/tax/calculations', {
      currency: req.currency.toLowerCase(),
      line_items: [
        { amount: Number(req.amountMinor), reference: req.reference, tax_code: SAAS_TAX_CODE },
      ],
      customer_details: {
        address: {
          line1: req.address.line1 ?? undefined,
          city: req.address.city ?? undefined,
          state: req.address.state ?? undefined,
          postal_code: req.address.postalCode ?? undefined,
          country: req.address.country,
        },
        address_source: 'billing',
      },
    });
    return {
      taxMinor: BigInt(r.tax_amount_exclusive),
      calculationRef: r.id,
      lines: (r.tax_breakdown ?? [])
        .filter((b) => b.amount > 0)
        .map((b) => {
          const pct = b.tax_rate_details?.percentage_decimal ?? '0';
          return {
            label: `${b.tax_rate_details?.display_name ?? 'Sales tax'}${b.tax_rate_details?.state ? ` (${b.tax_rate_details.state})` : ''} ${pct}%`,
            rateBp: Math.round(Number(pct) * 100),
            amountMinor: BigInt(b.amount),
          };
        }),
    };
  }

  async commit(calculationRef: string, reference: string): Promise<void> {
    await this.api.must('POST', '/tax/transactions/create_from_calculation', {
      calculation: calculationRef,
      reference,
    });
  }
}
