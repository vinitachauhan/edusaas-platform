import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  type ChargeRequest,
  type ChargeResult,
  type CheckoutRequest,
  type CheckoutResult,
  type GatewayEvent,
  header,
  type PaymentGateway,
  type PaymentMethodInfo,
  WebhookSignatureError,
} from './gateway';

export interface SimulatedPayload {
  id: string;
  type: 'payment.succeeded' | 'payment.failed';
  invoiceId: string;
  checkoutId: string | null;
  paymentRef: string;
  amountMinor: string;
  currency: string;
  method: PaymentMethodInfo | null;
  reason?: string;
}

export const SIMULATED_SIGNATURE_HEADER = 'x-simulated-signature';

/**
 * Local, dev and test only (refused in staging and production): a hosted checkout
 * page on the control plane with Pay and Decline buttons, signed webhooks through
 * the same handler as Razorpay and Stripe, and saved "mandates" whose next charge
 * succeeds or is declined, so the whole dunning path can be exercised.
 */
export class SimulatedGateway implements PaymentGateway {
  readonly name = 'simulated' as const;

  constructor(
    private readonly secret: string,
    private readonly publicUrl: string,
  ) {}

  async createCheckout(req: CheckoutRequest): Promise<CheckoutResult> {
    return {
      url: new URL(`/v1/simulated-gateway/checkout/${req.checkoutId}`, this.publicUrl).toString(),
      gatewayRef: `sim_checkout_${req.checkoutId}`,
      customerRef: req.customer.customerRef ?? `sim_cus_${req.customer.tenantId}`,
    };
  }

  async chargeSaved(req: ChargeRequest): Promise<ChargeResult> {
    const ref = `sim_pay_${req.idempotencyKey}`;
    return req.method.simulatedOutcome === 'decline'
      ? { status: 'failed', gatewayRef: ref, reason: 'card_declined' }
      : { status: 'succeeded', gatewayRef: ref };
  }

  async refund(paymentRef: string): Promise<string> {
    return `sim_refund_${paymentRef}_${randomUUID().slice(0, 8)}`;
  }

  /** The method a successful simulated checkout saves. */
  static method(currency: string, hint?: string): PaymentMethodInfo {
    const id = randomUUID();
    if (currency === 'INR')
      return hint === 'card'
        ? {
            kind: 'card',
            label: 'Card Visa •••• 4242 (simulated)',
            mandateRef: `sim_token_${id}`,
            customerRef: null,
          }
        : hint === 'emandate'
          ? {
              kind: 'emandate',
              label: 'Bank mandate (simulated)',
              mandateRef: `sim_token_${id}`,
              customerRef: null,
            }
          : {
              kind: 'upi',
              label: 'UPI AutoPay (simulated)',
              mandateRef: `sim_token_${id}`,
              customerRef: null,
            };
    return {
      kind: 'card',
      label: 'Card Visa •••• 4242 (simulated)',
      mandateRef: `sim_pm_${id}`,
      customerRef: null,
    };
  }

  sign(rawBody: string): string {
    return createHmac('sha256', this.secret).update(rawBody).digest('hex');
  }

  async parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<GatewayEvent> {
    const given = header(headers, SIMULATED_SIGNATURE_HEADER) ?? '';
    const expected = this.sign(rawBody.toString('utf8'));
    if (
      given.length !== expected.length ||
      !timingSafeEqual(Buffer.from(given), Buffer.from(expected))
    )
      throw new WebhookSignatureError('Bad simulated signature');
    const p = JSON.parse(rawBody.toString('utf8')) as SimulatedPayload;
    const refs = p.checkoutId ? [`sim_checkout_${p.checkoutId}`] : [];
    return p.type === 'payment.succeeded'
      ? {
          kind: 'payment.succeeded',
          eventId: p.id,
          invoiceId: p.invoiceId,
          checkoutId: p.checkoutId,
          refs,
          paymentRef: p.paymentRef,
          amountMinor: BigInt(p.amountMinor),
          currency: p.currency,
          method: p.method,
        }
      : {
          kind: 'payment.failed',
          eventId: p.id,
          invoiceId: p.invoiceId,
          checkoutId: p.checkoutId,
          refs,
          paymentRef: p.paymentRef,
          reason: p.reason ?? 'card_declined',
        };
  }
}
