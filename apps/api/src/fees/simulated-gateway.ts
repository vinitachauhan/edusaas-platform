import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  type RawBodyRequest,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from '@edusaas/config';
import { Public } from '../authz/decorators';
import { AppError, notFound } from '../common/errors';
import { parse, uuid } from '../common/validation';
import { decryptSecret } from '@edusaas/identity';
import { API_ENV, type ApiEnv } from '../env';
import { TenantDb } from '../tenancy/tenant-db.service';
import { FeeEventsService } from './fee-events.service';
import { formatMoney, n } from './fees.service';
import {
  type FeeGateway,
  type FeeGatewayRegistry,
  type FeeProvider,
  type GatewayCreds,
  RazorpayFeeGateway,
  SIMULATED_SIGNATURE_HEADER,
  SimulatedFeeGateway,
  type SettlementItem,
  type SimulatedEvent,
  StripeFeeGateway,
} from './gateways';

/** The simulated gateway's own books, in app.simulated_gateway_txn. */
export class SimulatedStore {
  constructor(private readonly db: TenantDb) {}

  settled(c: GatewayCreds, date: string): Promise<SettlementItem[]> {
    return this.db.runAsSystem(c.tenantId, async (trx) =>
      (
        await trx
          .selectFrom('app.simulated_gateway_txn')
          .selectAll()
          .where('account_id', '=', c.accountId)
          .where('settled_on', '=', date)
          .where('status', '=', 'succeeded')
          .orderBy('created_at')
          .execute()
      ).map((r) => ({
        kind: r.kind,
        ref: r.ref,
        amountMinor: n(r.amount_minor),
        feeMinor: n(r.fee_minor),
        taxMinor: n(r.tax_minor),
        notes: r.notes,
      })),
    );
  }

  async record(
    c: GatewayCreds,
    item: SettlementItem & { status?: 'succeeded' | 'failed'; currency?: string },
  ) {
    await this.db.runAsSystem(c.tenantId, async (trx) => {
      const t = await trx
        .selectFrom('app.tenant')
        .select(['currency', 'timezone'])
        .executeTakeFirstOrThrow();
      await trx
        .insertInto('app.simulated_gateway_txn')
        .values({
          tenant_id: c.tenantId,
          account_id: c.accountId,
          kind: item.kind,
          ref: item.ref,
          amount_minor: item.amountMinor,
          fee_minor: item.feeMinor,
          tax_minor: item.taxMinor,
          currency: item.currency ?? t.currency,
          notes: JSON.stringify(item.notes),
          status: item.status ?? 'succeeded',
          settled_on: new Intl.DateTimeFormat('en-CA', { timeZone: t.timezone }).format(new Date()),
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'account_id', 'ref']).doNothing())
        .execute();
    });
  }
}

export class DefaultFeeGatewayRegistry implements FeeGatewayRegistry {
  private readonly simulated: SimulatedFeeGateway;
  private readonly razorpay: RazorpayFeeGateway;
  private readonly stripe: StripeFeeGateway;

  constructor(
    private readonly env: ApiEnv,
    store: SimulatedStore,
  ) {
    this.simulated = new SimulatedFeeGateway(publicApiUrl(env), store);
    this.razorpay = new RazorpayFeeGateway({
      keyId: env.PLATFORM_RAZORPAY_KEY_ID,
      secret: env.PLATFORM_RAZORPAY_KEY_SECRET,
      webhookSecret: env.PLATFORM_RAZORPAY_WEBHOOK_SECRET,
      xAccount: env.RAZORPAYX_ACCOUNT_NUMBER,
    });
    this.stripe = new StripeFeeGateway({
      secret: env.PLATFORM_STRIPE_SECRET_KEY,
      webhookSecret: env.PLATFORM_STRIPE_WEBHOOK_SECRET,
    });
  }

  get(provider: FeeProvider): FeeGateway {
    if (provider === 'simulated') {
      if (!simulatedAllowed(this.env)) throw notFound('Gateway');
      return this.simulated;
    }
    return provider === 'razorpay' ? this.razorpay : this.stripe;
  }
}

export const simulatedAllowed = (env: ApiEnv) => env.APP_ENV === 'local' || env.APP_ENV === 'dev';
export const publicApiUrl = (env: ApiEnv) =>
  env.API_PUBLIC_URL ?? `http://localhost:${env.API_PORT}`;

/** Gateway webhooks for fee accounts (ADR 0010 §6); verified per account. */
@Public()
@Controller('v1/fee-webhooks')
export class FeeWebhooksController {
  constructor(private readonly events: FeeEventsService) {}

  @Post(':tenantId/:accountId')
  @HttpCode(200)
  receive(
    @Param('tenantId') tenantId: string,
    @Param('accountId') accountId: string,
    @Req() req: RawBodyRequest<Request>,
  ) {
    return this.events.handleWebhook(
      parse(uuid, tenantId),
      parse(uuid, accountId),
      req.rawBody,
      req.headers,
    );
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The simulated gateway's hosted page (local and dev only). Paying records the
 * transaction in the gateway's books, then signs and delivers the webhook exactly as a
 * real gateway would. `deliver=false` drops the webhook, to exercise reconciliation.
 */
@Public()
@Controller('v1/simulated-fee-gateway')
export class SimulatedFeeGatewayController {
  constructor(
    private readonly db: TenantDb,
    private readonly events: FeeEventsService,
    @Inject(API_ENV) private readonly apiEnv: ApiEnv,
  ) {}

  private async checkout(tenantId: string, checkoutId: string) {
    if (!simulatedAllowed(this.apiEnv)) throw notFound('Page');
    return this.db.runAsSystem(tenantId, async (trx) => {
      const c = await trx
        .selectFrom('app.fee_checkout as c')
        .innerJoin('app.gateway_account as a', 'a.id', 'c.account_id')
        .leftJoin('app.student as s', 's.id', 'c.student_id')
        .innerJoin('app.tenant as t', 't.tenant_id', 'c.tenant_id')
        .select([
          'c.id',
          'c.status',
          'c.amount_minor',
          'c.currency',
          'c.account_id',
          'a.provider',
          'a.webhook_secret_enc',
          's.full_name',
          'c.purpose',
          't.name as tenant_name',
        ])
        .where('c.id', '=', checkoutId)
        .executeTakeFirst();
      if (!c || c.provider !== 'simulated') throw notFound('Checkout');
      return c;
    });
  }

  private safeReturn(url: string | undefined) {
    if (!url) return null;
    const origins = this.apiEnv.CORS_ORIGINS.split(',').map((o) => o.trim());
    return origins.some((o) => url.startsWith(`${o}/`)) ? url : null;
  }

  @Get(':tenantId/:checkoutId')
  async page(
    @Param('tenantId') tenantId: string,
    @Param('checkoutId') checkoutId: string,
    @Query('return') ret: string | undefined,
    @Res() res: Response,
  ) {
    const c = await this.checkout(parse(uuid, tenantId), parse(uuid, checkoutId));
    const amount = esc(formatMoney(n(c.amount_minor), c.currency));
    const action = `/v1/simulated-fee-gateway/${tenantId}/${checkoutId}${ret ? `?return=${encodeURIComponent(ret)}` : ''}`;
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('cache-control', 'no-store');
    res.send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Simulated payment</title><style>body{font:16px system-ui;margin:2rem auto;max-width:28rem;padding:0 1rem}button{font:inherit;min-height:44px;margin:.25rem 0;width:100%}</style></head>
<body><main><h1>Simulated payment</h1><p>Test gateway for local development. No money moves.</p>
<p>${esc(c.tenant_name)}: ${c.purpose === 'canteen_topup' ? 'canteen top-up' : `fees for ${esc(c.full_name ?? '')}`}</p><p><strong>${amount}</strong></p>
${
  c.status === 'created'
    ? `<form method="post" action="${esc(action)}"><input type="hidden" name="outcome" value="succeed"><input type="hidden" name="method" value="upi"><button>Pay by UPI</button></form>
<form method="post" action="${esc(action)}"><input type="hidden" name="outcome" value="succeed"><input type="hidden" name="method" value="card"><button>Pay by card</button></form>
<form method="post" action="${esc(action)}"><input type="hidden" name="outcome" value="decline"><button>Decline</button></form>`
    : `<p>This checkout is ${esc(c.status)}.</p>`
}
</main></body></html>`);
  }

  @Post(':tenantId/:checkoutId')
  @HttpCode(200)
  async pay(
    @Param('tenantId') tenantId: string,
    @Param('checkoutId') checkoutId: string,
    @Query('return') ret: string | undefined,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const tid = parse(uuid, tenantId);
    const b = parse(
      z.object({
        outcome: z.enum(['succeed', 'decline']),
        method: z.enum(['upi', 'card']).default('upi'),
        deliver: z
          .union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')])
          .default(true),
      }),
      body,
    );
    const c = await this.checkout(tid, parse(uuid, checkoutId));
    if (c.status !== 'created')
      throw new AppError(409, 'checkout_closed', `This checkout is ${c.status}`);
    const amount = n(c.amount_minor);
    const ref = `simpay_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const fee = b.outcome === 'succeed' ? Math.round(amount * 0.02) : 0;
    if (b.outcome === 'succeed')
      await new SimulatedStore(this.db).record(
        { accountId: c.account_id, tenantId: tid } as GatewayCreds,
        {
          kind: 'payment',
          ref,
          amountMinor: amount,
          feeMinor: fee,
          taxMinor: 0,
          notes: { checkout_id: c.id },
          currency: c.currency,
        },
      );
    let delivered: unknown = null;
    if (b.deliver) {
      const event: SimulatedEvent =
        b.outcome === 'succeed'
          ? {
              id: `evt_${randomUUID()}`,
              type: 'payment.succeeded',
              ref,
              checkoutId: c.id,
              amountMinor: amount,
              currency: c.currency,
              method: b.method,
              feeMinor: fee,
            }
          : {
              id: `evt_${randomUUID()}`,
              type: 'payment.failed',
              ref,
              checkoutId: c.id,
              reason: 'Declined by the test card',
            };
      delivered = await this.deliver(tid, c.account_id, c.webhook_secret_enc, event);
    }
    const back = this.safeReturn(ret);
    if (back && !req.header('accept')?.includes('application/json'))
      return res.redirect(303, `${back}${back.includes('?') ? '&' : '?'}checkout=${c.id}`);
    res.json({ ok: true, ref, delivered });
  }

  /** Signs and hands an event to the real webhook handler. */
  async deliver(
    tenantId: string,
    accountId: string,
    secretEnc: string | null,
    event: SimulatedEvent,
  ) {
    const secret = secretEnc ? decryptSecret(this.apiEnv.MFA_ENCRYPTION_KEY, secretEnc) : '';
    const raw = JSON.stringify(event);
    return this.events.handleWebhook(tenantId, accountId, Buffer.from(raw), {
      [SIMULATED_SIGNATURE_HEADER]: SimulatedFeeGateway.sign(secret, raw),
    });
  }
}
