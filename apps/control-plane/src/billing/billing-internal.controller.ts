import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { badRequest, parse, uuid } from '@edusaas/http';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { Internal } from '../infra/decorators';
import { InvoiceService } from './invoices.service';
import { SubscriptionsService } from './subscriptions.service';

const cycle = z.enum(['monthly', 'annual']);
const methodHint = z.enum(['upi', 'card', 'emandate']).optional();

/**
 * Regional APIs → control plane (ADR 0005 §6). The region authenticates the owner,
 * checks `tenant.billing.manage` and proxies here with the tenant id; this side
 * trusts only the service token and never a tenant id from the browser.
 */
@Internal()
@Controller('internal/v1/tenants/:id')
export class BillingInternalController {
  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    private readonly subscriptions: SubscriptionsService,
    private readonly invoices: InvoiceService,
  ) {}

  /** Called by provisioning (Flow 1) in the same request that creates the tenant. */
  @Post('subscription')
  @HttpCode(200)
  start(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        region: z.enum(['in', 'us']),
        country: z.string().regex(/^[A-Z]{2}$/),
        legalName: z.string().trim().min(2).max(200),
        planKey: z.string().max(40).nullable().optional(),
        isDemo: z.boolean().default(false),
        contact: z
          .object({
            email: z.string().email().max(254).nullable().optional(),
            phone: z.string().max(20).nullable().optional(),
          })
          .optional(),
      }),
      body,
    );
    return this.subscriptions.ensure({ tenantId: parse(uuid, id), ...b });
  }

  @Get('billing')
  overview(@Param('id') id: string) {
    return this.subscriptions.overview(parse(uuid, id));
  }

  @Post('billing/account')
  @HttpCode(204)
  async account(@Param('id') id: string, @Body() body: unknown) {
    const nullableText = (max: number) =>
      z
        .string()
        .trim()
        .max(max)
        .nullable()
        .transform((v) => (v ? v : null));
    const p = parse(
      z
        .object({
          legalName: z.string().trim().min(2).max(200),
          addressLine1: nullableText(200),
          addressLine2: nullableText(200),
          city: nullableText(100),
          stateCode: z
            .string()
            .regex(/^\d{2}$|^[A-Z]{2}$/)
            .nullable(),
          postalCode: nullableText(20),
          gstin: nullableText(15),
          billingEmail: z.string().trim().email().max(254).nullable(),
          billingPhone: z
            .string()
            .trim()
            .regex(/^\+[1-9]\d{6,14}$/)
            .nullable(),
        })
        .partial(),
      body,
    );
    await this.subscriptions.updateAccount(parse(uuid, id), p);
  }

  @Post('billing/quotes')
  quote(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ planKey: z.string().max(40), cycle }), body);
    return this.subscriptions.createQuote(parse(uuid, id), b);
  }

  /** Credit packs (one-time add-ons granting SMS and WhatsApp credits), priced today. */
  @Get('billing/credit-packs')
  creditPacks(@Param('id') id: string) {
    return this.subscriptions.creditPacks(parse(uuid, id));
  }

  @Post('billing/addon-quotes')
  addonQuote(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(
      z.object({
        addonKey: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
        quantity: z.number().int().min(1).max(100),
      }),
      body,
    );
    return this.subscriptions.createAddonQuote(parse(uuid, id), b);
  }

  @Post('billing/quotes/:quoteId/accept')
  @HttpCode(200)
  accept(@Param('id') id: string, @Param('quoteId') quoteId: string, @Body() body: unknown) {
    const b = parse(z.object({ returnUrl: z.string().url(), methodHint }), body);
    return this.subscriptions.acceptQuote(parse(uuid, id), parse(uuid, quoteId), {
      returnUrl: this.returnUrl(b.returnUrl),
      methodHint: b.methodHint,
    });
  }

  @Post('billing/invoices/:invoiceId/pay')
  @HttpCode(200)
  pay(@Param('id') id: string, @Param('invoiceId') invoiceId: string, @Body() body: unknown) {
    const b = parse(z.object({ returnUrl: z.string().url(), methodHint }), body);
    return this.subscriptions.payInvoice(parse(uuid, id), parse(uuid, invoiceId), {
      returnUrl: this.returnUrl(b.returnUrl),
      methodHint: b.methodHint,
    });
  }

  @Get('billing/invoices')
  list(@Param('id') id: string, @Query() query: unknown) {
    const q = parse(
      z.object({ status: z.enum(['open', 'paid', 'void', 'uncollectible']).optional() }),
      query,
    );
    return this.invoices.list({ tenantId: parse(uuid, id), status: q.status, limit: 100 });
  }

  @Get('billing/invoices/:invoiceId')
  invoice(@Param('id') id: string, @Param('invoiceId') invoiceId: string) {
    return this.invoices.view(parse(uuid, invoiceId), parse(uuid, id));
  }

  @Post('billing/change')
  @HttpCode(200)
  change(@Param('id') id: string, @Body() body: unknown) {
    return this.subscriptions.scheduleChange(
      parse(uuid, id),
      parse(z.object({ planKey: z.string().max(40), cycle }), body),
    );
  }

  @Post('billing/cancel')
  @HttpCode(204)
  async cancel(@Param('id') id: string) {
    await this.subscriptions.cancel(parse(uuid, id));
  }

  @Post('billing/resume')
  @HttpCode(204)
  async resume(@Param('id') id: string) {
    await this.subscriptions.resume(parse(uuid, id));
  }

  @Post('billing/payment-method/remove')
  @HttpCode(204)
  async removeMethod(@Param('id') id: string) {
    await this.subscriptions.removePaymentMethod(parse(uuid, id));
  }

  @Post('billing/coupon')
  @HttpCode(200)
  coupon(@Param('id') id: string, @Body() body: unknown) {
    const { code } = parse(z.object({ code: z.string().trim().min(3).max(30) }), body);
    return this.subscriptions.applyCoupon(parse(uuid, id), code, null);
  }

  /**
   * Gateways send the payer back to this URL, so it must be our web app (or a
   * tenant subdomain of it): never an arbitrary site.
   */
  private returnUrl(raw: string): string {
    const u = new URL(raw);
    const web = new URL(this.env.WEB_APP_URL);
    const sameSite =
      u.protocol === web.protocol &&
      u.port === web.port &&
      (u.hostname === web.hostname || u.hostname.endsWith(`.${web.hostname}`));
    if (!sameSite || u.username || u.password)
      throw badRequest('invalid_return_url', 'The return address must be on the EduSaaS web app');
    return u.toString();
  }
}
