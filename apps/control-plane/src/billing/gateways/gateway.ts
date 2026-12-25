/**
 * Payment gateways collect money; they are not the billing engine (ADR 0005 §2).
 * Each adapter turns our invoice into a checkout or an off-session charge, and a
 * signed webhook back into a GatewayEvent the payments service understands.
 */

export type GatewayName = 'razorpay' | 'stripe' | 'simulated';

/** Razorpay mandate types; Stripe chooses on its own page. */
export type MethodHint = 'upi' | 'card' | 'emandate';

export interface GatewayCustomer {
  tenantId: string;
  name: string;
  email: string | null;
  phone: string | null;
  /** The gateway's customer id, if we have one. */
  customerRef: string | null;
}

export interface CheckoutRequest {
  /** Our checkout row id, echoed back by the gateway. */
  checkoutId: string;
  invoiceId: string;
  amountMinor: bigint;
  currency: string;
  description: string;
  customer: GatewayCustomer;
  returnUrl: string;
  methodHint?: MethodHint;
}

export interface CheckoutResult {
  url: string;
  gatewayRef: string;
  customerRef: string | null;
}

export interface SavedMethod {
  mandateRef: string;
  customerRef: string | null;
  simulatedOutcome?: 'succeed' | 'decline' | null;
}

export interface ChargeRequest {
  invoiceId: string;
  attempt: number;
  amountMinor: bigint;
  currency: string;
  description: string;
  customer: GatewayCustomer;
  method: SavedMethod;
  /** Same key → the gateway charges once, whatever we retry. */
  idempotencyKey: string;
}

export type ChargeResult =
  | { status: 'succeeded'; gatewayRef: string }
  | { status: 'pending'; gatewayRef: string }
  | { status: 'failed'; gatewayRef: string | null; reason: string };

export interface PaymentMethodInfo {
  kind: string;
  label: string;
  mandateRef: string;
  customerRef: string | null;
}

export type GatewayEvent =
  | {
      kind: 'payment.succeeded';
      eventId: string;
      /** Ours, when the gateway carried our metadata. */
      invoiceId: string | null;
      checkoutId: string | null;
      /** The gateway's references that may match a checkout or a pending payment. */
      refs: string[];
      paymentRef: string;
      amountMinor: bigint;
      currency: string;
      method: PaymentMethodInfo | null;
    }
  | {
      kind: 'payment.failed';
      eventId: string;
      invoiceId: string | null;
      checkoutId: string | null;
      refs: string[];
      paymentRef: string | null;
      reason: string;
    }
  | { kind: 'ignored'; eventId: string; type: string };

export class WebhookSignatureError extends Error {}

export interface PaymentGateway {
  readonly name: GatewayName;
  createCheckout(req: CheckoutRequest): Promise<CheckoutResult>;
  chargeSaved(req: ChargeRequest): Promise<ChargeResult>;
  refund(
    paymentRef: string,
    amountMinor: bigint,
    currency: string,
    idempotencyKey: string,
  ): Promise<string>;
  /** Verifies the signature (throws WebhookSignatureError) and reads the event. */
  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<GatewayEvent>;
}

export interface TaxQuoteRequest {
  currency: string;
  amountMinor: bigint;
  reference: string;
  address: {
    line1: string | null;
    city: string | null;
    state: string | null;
    postalCode: string | null;
    country: string;
  };
}

export interface TaxQuote {
  taxMinor: bigint;
  lines: Array<{ label: string; rateBp: number; amountMinor: bigint }>;
  calculationRef: string | null;
}

/** US sales tax (Stripe Tax) for the us_sales_tax regime. */
export interface TaxCalculator {
  calculate(req: TaxQuoteRequest): Promise<TaxQuote>;
  /** Records the sale for tax reporting once paid. */
  commit(calculationRef: string, reference: string): Promise<void>;
}

export function header(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

/** Stripe-style form encoding with bracketed keys. */
export function formEncode(value: Record<string, unknown>, prefix = ''): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (item !== null && typeof item === 'object')
          parts.push(formEncode(item as Record<string, unknown>, `${key}[${i}]`));
        else
          parts.push(`${encodeURIComponent(`${key}[${i}]`)}=${encodeURIComponent(String(item))}`);
      });
    } else if (typeof v === 'object') {
      parts.push(formEncode(v as Record<string, unknown>, key));
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(v))}`);
    }
  }
  return parts.filter(Boolean).join('&');
}
