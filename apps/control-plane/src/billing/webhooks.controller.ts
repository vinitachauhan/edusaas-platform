import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import type { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { z } from '@edusaas/config';
import { AppError, notFound, parse, uuid } from '@edusaas/http';
import { Public } from '../infra/decorators';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { big } from './catalogue.service';
import {
  SIMULATED_SIGNATURE_HEADER,
  SimulatedGateway,
  type SimulatedPayload,
} from './gateways/simulated';
import { GATEWAYS, type GatewayRegistry } from './infra';
import { WebhookService } from './webhooks.service';

/**
 * Gateway webhooks (ADR 0005 §5). Signatures are checked against the exact bytes
 * received, so the app is created with `rawBody: true`.
 */
@Public()
@Controller('v1/webhooks')
export class WebhooksController {
  constructor(private readonly webhooks: WebhookService) {}

  @Post(':gateway')
  @HttpCode(200)
  async receive(@Param('gateway') gateway: string, @Req() req: RawBodyRequest<Request>) {
    const name = parse(z.enum(['razorpay', 'stripe', 'simulated']), gateway);
    return this.webhooks.handle(name, req.rawBody, req.headers);
  }
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (minor: bigint, currency: string) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).format(Number(minor) / 100);

/**
 * The simulated gateway's hosted checkout (local, dev and test only). It signs a
 * webhook exactly as a real gateway would and feeds it through the same handler.
 */
@Public()
@Controller('v1/simulated-gateway')
export class SimulatedGatewayController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(GATEWAYS) private readonly gateways: GatewayRegistry,
    private readonly webhooks: WebhookService,
  ) {}

  private simulated(): SimulatedGateway {
    const g = this.gateways.byName('simulated');
    if (!(g instanceof SimulatedGateway)) throw notFound('Page');
    return g;
  }

  private async checkout(id: string) {
    const c = await this.db
      .selectFrom('platform.checkout as c')
      .innerJoin('platform.invoice as i', 'i.id', 'c.invoice_id')
      .select([
        'c.id',
        'c.invoice_id',
        'c.status',
        'c.return_url',
        'c.gateway',
        'i.currency',
        'i.total_minor',
        'i.amount_paid_minor',
        'i.amount_credited_minor',
        'i.plan_key',
        'i.number',
      ])
      .where('c.id', '=', parse(uuid, id))
      .executeTakeFirst();
    if (!c || c.gateway !== 'simulated') throw notFound('Checkout');
    return c;
  }

  @Get('checkout/:id')
  async page(@Param('id') id: string, @Res() res: Response) {
    this.simulated();
    const c = await this.checkout(id);
    const due = big(c.total_minor) - big(c.amount_paid_minor) - big(c.amount_credited_minor);
    const methods = c.currency === 'INR' ? ['upi', 'card', 'emandate'] : ['card'];
    const labels: Record<string, string> = {
      upi: 'UPI AutoPay',
      card: 'Card',
      emandate: 'Net banking e-mandate',
    };
    const done = c.status !== 'open';
    res.setHeader(
      'content-security-policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    );
    res.setHeader('cache-control', 'no-store');
    res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Simulated checkout</title>
<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:3rem auto;padding:0 1rem;color:#1f2937}
.card{border:1px solid #d1d5db;border-radius:.75rem;padding:1.5rem}h1{font-size:1.25rem}
.note{background:#fef3c7;color:#78350f;padding:.5rem .75rem;border-radius:.5rem;font-size:.875rem}
fieldset{border:0;padding:0;margin:1rem 0}label{display:block;margin:.25rem 0}
button{font:inherit;padding:.6rem 1rem;border-radius:.5rem;border:1px solid #1d4ed8;margin-right:.5rem;cursor:pointer}
.pay{background:#1d4ed8;color:#fff}.decline{background:#fff;color:#991b1b;border-color:#991b1b}</style></head>
<body><main class="card">
<p class="note" role="note">Simulated gateway: no real money moves. Available in local, dev and test only.</p>
<h1>Pay ${esc(money(due, c.currency))}</h1>
<p>${esc(c.number ? `Invoice ${c.number}` : `EduSaaS ${c.plan_key ?? ''} plan`)}</p>
${
  done
    ? `<p>This checkout is ${esc(c.status)}.</p><p><a href="${esc(c.return_url)}">Return to EduSaaS</a></p>`
    : `<form method="post" action="/v1/simulated-gateway/checkout/${esc(c.id)}">
<fieldset><legend>Payment method</legend>
${methods.map((m, i) => `<label><input type="radio" name="method" value="${m}"${i === 0 ? ' checked' : ''}> ${esc(labels[m]!)}</label>`).join('\n')}
</fieldset>
<button class="pay" type="submit" name="outcome" value="pay">Pay</button>
<button class="decline" type="submit" name="outcome" value="decline">Decline</button>
</form>`
}
</main></body></html>`);
  }

  /** Accepts the form (or JSON from tests), signs the event and redirects back. */
  @Post('checkout/:id')
  async complete(
    @Param('id') id: string,
    @Body() body: unknown,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const gateway = this.simulated();
    const c = await this.checkout(id);
    const b = parse(
      z.object({
        outcome: z.enum(['pay', 'decline']),
        method: z.enum(['upi', 'card', 'emandate']).optional(),
      }),
      body,
    );
    if (c.status !== 'open') throw new AppError(409, 'checkout_closed', 'This checkout is closed');
    const due = big(c.total_minor) - big(c.amount_paid_minor) - big(c.amount_credited_minor);
    const payload: SimulatedPayload = {
      id: `sim_evt_${randomUUID()}`,
      type: b.outcome === 'pay' ? 'payment.succeeded' : 'payment.failed',
      invoiceId: c.invoice_id,
      checkoutId: c.id,
      paymentRef: `sim_pay_${randomUUID()}`,
      amountMinor: due.toString(),
      currency: c.currency,
      method: b.outcome === 'pay' ? SimulatedGateway.method(c.currency, b.method) : null,
      reason: b.outcome === 'decline' ? 'card_declined' : undefined,
    };
    const raw = JSON.stringify(payload);
    await this.webhooks.handle('simulated', Buffer.from(raw), {
      [SIMULATED_SIGNATURE_HEADER]: gateway.sign(raw),
    });
    const back = new URL(c.return_url);
    back.searchParams.set('checkout', b.outcome === 'pay' ? 'success' : 'failed');
    if ((req.headers.accept ?? '').includes('application/json')) {
      res.json({ status: b.outcome === 'pay' ? 'succeeded' : 'failed', redirect: back.toString() });
      return;
    }
    res.redirect(303, back.toString());
  }
}
