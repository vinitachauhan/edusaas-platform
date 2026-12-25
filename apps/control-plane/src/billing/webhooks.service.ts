import { Inject, Injectable, Logger } from '@nestjs/common';
import { AppError } from '@edusaas/http';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { type GatewayEvent, type GatewayName, WebhookSignatureError } from './gateways/gateway';
import { GATEWAYS, type GatewayRegistry } from './infra';
import { SubscriptionsService } from './subscriptions.service';

/**
 * Gateway webhooks: verify, de-duplicate by event id, find our invoice, settle or
 * record the failure. Safe to receive the same event many times.
 */
@Injectable()
export class WebhookService {
  private readonly logger = new Logger('Webhooks');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(GATEWAYS) private readonly gateways: GatewayRegistry,
    private readonly subscriptions: SubscriptionsService,
  ) {}

  async handle(
    name: GatewayName,
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
  ) {
    const gateway = this.gateways.byName(name);
    if (!gateway) throw new AppError(404, 'not_found', 'Unknown gateway');
    if (!rawBody?.length) throw new AppError(400, 'empty_body', 'Empty webhook');
    let event: GatewayEvent;
    try {
      event = await gateway.parseWebhook(rawBody, headers);
    } catch (e) {
      if (e instanceof WebhookSignatureError)
        throw new AppError(401, 'bad_signature', 'Webhook signature does not match');
      throw new AppError(400, 'bad_webhook', 'Webhook could not be read');
    }
    const fresh = await this.db
      .insertInto('platform.webhook_event')
      .values({
        gateway: name,
        event_id: event.eventId,
        kind: event.kind === 'ignored' ? event.type : event.kind,
      })
      .onConflict((oc) => oc.columns(['gateway', 'event_id']).doNothing())
      .executeTakeFirst();
    if (Number(fresh.numInsertedOrUpdatedRows ?? 0) === 0)
      return { received: true, duplicate: true };
    if (event.kind === 'ignored') return { received: true };

    const invoiceId = await this.resolveInvoice(name, event);
    if (!invoiceId) {
      this.logger.warn(`${name} event ${event.eventId} matched no invoice`);
      return { received: true, matched: false };
    }
    const checkoutId =
      event.checkoutId ??
      (
        await this.db
          .selectFrom('platform.checkout')
          .select('id')
          .where('gateway', '=', name)
          .where('gateway_ref', 'in', event.refs.length ? event.refs : ['-'])
          .executeTakeFirst()
      )?.id ??
      null;
    if (event.kind === 'payment.succeeded')
      await this.subscriptions.settle(invoiceId, {
        gateway: name,
        paymentRef: event.paymentRef,
        amountMinor: event.amountMinor,
        currency: event.currency,
        method: event.method,
        checkoutId,
      });
    else
      await this.subscriptions.recordFailure(invoiceId, {
        gateway: name,
        paymentRef: event.paymentRef,
        reason: event.reason,
        checkoutId,
      });
    return { received: true, matched: true };
  }

  /** Our metadata first; else a checkout or pending payment holding one of the gateway's references. */
  private async resolveInvoice(
    name: GatewayName,
    e: Exclude<GatewayEvent, { kind: 'ignored' }>,
  ): Promise<string | null> {
    if (e.invoiceId) {
      const inv = await this.db
        .selectFrom('platform.invoice')
        .select('id')
        .where('id', '=', e.invoiceId)
        .executeTakeFirst()
        .catch(() => undefined);
      if (inv) return inv.id;
    }
    if (!e.refs.length) return null;
    const c = await this.db
      .selectFrom('platform.checkout')
      .select('invoice_id')
      .where('gateway', '=', name)
      .where('gateway_ref', 'in', e.refs)
      .executeTakeFirst();
    if (c) return c.invoice_id;
    const p = await this.db
      .selectFrom('platform.payment')
      .select('invoice_id')
      .where('gateway', '=', name)
      .where('gateway_ref', 'in', e.refs)
      .executeTakeFirst();
    return p?.invoice_id ?? null;
  }
}
