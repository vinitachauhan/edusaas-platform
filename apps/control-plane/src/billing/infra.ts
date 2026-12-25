import { Logger } from '@nestjs/common';
import { AppError } from '@edusaas/http';
import type { ControlEnv } from '../env';
import type { GatewayName, PaymentGateway, TaxCalculator } from './gateways/gateway';
import { RazorpayGateway } from './gateways/razorpay';
import { SimulatedGateway } from './gateways/simulated';
import { StripeGateway, StripeTax } from './gateways/stripe';

/** Every billing decision reads time from here, so tests can move it forward. */
export interface BillingClock {
  now(): Date;
}
export const BILLING_CLOCK = Symbol('BILLING_CLOCK');
export const systemClock: BillingClock = { now: () => new Date() };

export const GATEWAYS = Symbol('GATEWAYS');
export const FX_PROVIDER = Symbol('FX_PROVIDER');
export const BILLING_SENDER = Symbol('BILLING_SENDER');

/**
 * Picks the adapter for a tenant's gateway. Without keys, outside staging and
 * production, the simulated gateway stands in so the whole flow runs locally.
 */
export class GatewayRegistry {
  private readonly real: Partial<Record<'razorpay' | 'stripe', PaymentGateway>> = {};
  readonly simulated: SimulatedGateway;
  readonly tax: TaxCalculator | null;
  private readonly allowSimulated: boolean;

  constructor(
    env: ControlEnv,
    overrides: {
      razorpay?: PaymentGateway;
      stripe?: PaymentGateway;
      tax?: TaxCalculator | null;
    } = {},
  ) {
    this.allowSimulated = env.APP_ENV !== 'production' && env.APP_ENV !== 'staging';
    this.simulated = new SimulatedGateway(
      env.SIMULATED_GATEWAY_SECRET,
      env.CONTROL_PLANE_PUBLIC_URL,
    );
    if (overrides.razorpay) this.real.razorpay = overrides.razorpay;
    else if (env.RAZORPAY_KEY_ID && env.RAZORPAY_KEY_SECRET && env.RAZORPAY_WEBHOOK_SECRET)
      this.real.razorpay = new RazorpayGateway(
        env.RAZORPAY_KEY_ID,
        env.RAZORPAY_KEY_SECRET,
        env.RAZORPAY_WEBHOOK_SECRET,
      );
    if (overrides.stripe) this.real.stripe = overrides.stripe;
    else if (env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET)
      this.real.stripe = new StripeGateway(env.STRIPE_SECRET_KEY, env.STRIPE_WEBHOOK_SECRET);
    this.tax =
      overrides.tax !== undefined
        ? overrides.tax
        : env.STRIPE_SECRET_KEY
          ? new StripeTax(env.STRIPE_SECRET_KEY)
          : null;
  }

  /** The gateway that charges a tenant whose country uses `configured`. */
  forAccount(configured: 'razorpay' | 'stripe'): PaymentGateway {
    const g = this.real[configured];
    if (g) return g;
    if (this.allowSimulated) return this.simulated;
    throw new AppError(
      503,
      'gateway_not_configured',
      `The ${configured} gateway is not configured`,
    );
  }

  byName(name: GatewayName): PaymentGateway | null {
    if (name === 'simulated') return this.allowSimulated ? this.simulated : null;
    return this.real[name] ?? null;
  }

  get simulatedAllowed(): boolean {
    return this.allowSimulated;
  }
}

// ------------------------------------------------------------------ FX

export interface FxQuote {
  date: string;
  rates: Record<string, string>;
}

/** Daily USD → currency reference rates. */
export interface FxProvider {
  readonly source: 'frankfurter';
  latest(quotes: string[]): Promise<FxQuote>;
}

/** Frankfurter: ECB reference rates, no key (Q6's fallback provider). */
export class FrankfurterProvider implements FxProvider {
  readonly source = 'frankfurter' as const;
  constructor(private readonly baseUrl: string) {}

  async latest(quotes: string[]): Promise<FxQuote> {
    const url = `${this.baseUrl.replace(/\/$/, '')}/latest?base=USD&symbols=${quotes.join(',')}`;
    let res: Response;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new AppError(503, 'fx_unavailable', 'The exchange-rate provider could not be reached');
    }
    if (!res.ok)
      throw new AppError(502, 'fx_error', `The exchange-rate provider returned ${res.status}`);
    const body = (await res.json()) as { date: string; rates: Record<string, number> };
    return {
      date: body.date,
      rates: Object.fromEntries(Object.entries(body.rates).map(([k, v]) => [k, v.toFixed(8)])),
    };
  }
}

// ------------------------------------------------------------- messages

export type BillingTemplate =
  | 'trial_ending'
  | 'trial_ended'
  | 'payment_received'
  | 'payment_failed'
  | 'read_only'
  | 'suspended'
  | 'upgrade_required'
  | 'renewal_needs_quote';

export interface BillingMessage {
  channel: 'email' | 'sms' | 'whatsapp';
  to: string;
  template: BillingTemplate;
  params: Record<string, string>;
}

/** Email (SES), SMS (DLT templates) and WhatsApp providers plug in here (Phase 9). */
export interface BillingSender {
  send(m: BillingMessage): Promise<void>;
}

/** Local, dev and test: logs messages and keeps the last ones for tests. */
export class LogBillingSender implements BillingSender {
  private readonly logger = new Logger('BillingMessages');
  readonly sent: BillingMessage[] = [];

  async send(m: BillingMessage): Promise<void> {
    this.sent.push(m);
    if (this.sent.length > 500) this.sent.shift();
    this.logger.log(`[${m.channel}] ${m.template} → ${m.to} ${JSON.stringify(m.params)}`);
  }
}
