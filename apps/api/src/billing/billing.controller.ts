import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { Ctx, requireTenant, type RequestContext } from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { TenantDb } from '../tenancy/tenant-db.service';
import { TenantResolver } from '../tenancy/tenant-resolver.service';

const cycle = z.enum(['monthly', 'annual']);
const planKey = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);
const pay = z.object({
  returnUrl: z.string().url().max(2000),
  methodHint: z.enum(['upi', 'card', 'emandate']).optional(),
});

/**
 * The owner's billing page (ADR 0005 §6). Billing data lives in the control plane;
 * this region checks the caller and forwards with the tenant id it resolved, never
 * one from the browser. Paying, cancelling and billing details are refused while
 * platform staff impersonate the owner.
 */
@Controller('v1/billing')
export class BillingController {
  constructor(
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
    private readonly db: TenantDb,
    private readonly audit: AuditService,
    private readonly resolver: TenantResolver,
  ) {}

  private forward<T = unknown>(
    ctx: RequestContext,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ) {
    return this.controlPlane.billing<T>(requireTenant(ctx).tenantId, method, path, body);
  }

  private async record(ctx: RequestContext, action: string, metadata: Record<string, unknown>) {
    const t = requireTenant(ctx);
    await this.db.run(ctx, (trx) =>
      this.audit.record(trx, ctx, action, { type: 'tenant', id: t.tenantId }, metadata),
    );
  }

  /** State changes made here reach this region by push; drop the cached copy too. */
  private refresh(ctx: RequestContext) {
    const t = requireTenant(ctx);
    this.resolver.invalidate(t.tenantId, t.subdomain);
  }

  @Get()
  @RequirePermission('tenant.billing.manage')
  overview(@Ctx() ctx: RequestContext) {
    return this.forward(ctx, 'GET', '');
  }

  @Post('account')
  @HttpCode(204)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async account(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(
      z
        .object({
          legalName: z.string().trim().min(2).max(200),
          addressLine1: z.string().trim().max(200).nullable(),
          addressLine2: z.string().trim().max(200).nullable(),
          city: z.string().trim().max(100).nullable(),
          stateCode: z.string().max(2).nullable(),
          postalCode: z.string().trim().max(20).nullable(),
          gstin: z.string().trim().max(15).nullable(),
          billingEmail: z.string().trim().email().max(254).nullable(),
          billingPhone: z.string().trim().max(20).nullable(),
        })
        .partial(),
      body,
    );
    await this.forward(ctx, 'POST', '/account', b);
    await this.record(ctx, 'billing.details_changed', { fields: Object.keys(b) });
  }

  @Post('quotes')
  @RequirePermission('tenant.billing.manage')
  quote(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    return this.forward(ctx, 'POST', '/quotes', parse(z.object({ planKey, cycle }), body));
  }

  /** SMS and WhatsApp credit packs (ADR 0011 §5), bought like a plan: quote, accept, pay. */
  @Get('credit-packs')
  @RequirePermission('tenant.billing.manage')
  creditPacks(@Ctx() ctx: RequestContext) {
    return this.forward(ctx, 'GET', '/credit-packs');
  }

  @Post('addon-quotes')
  @RequirePermission('tenant.billing.manage')
  addonQuote(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        addonKey: z.string().regex(/^[a-z][a-z0-9_]{1,40}$/),
        quantity: z.number().int().min(1).max(100),
      }),
      body,
    );
    return this.forward(ctx, 'POST', '/addon-quotes', b);
  }

  @Post('quotes/:quoteId/accept')
  @HttpCode(200)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async accept(
    @Ctx() ctx: RequestContext,
    @Param('quoteId') quoteId: string,
    @Body() body: unknown,
  ) {
    const id = parse(uuid, quoteId);
    const r = await this.forward<{ status: string; invoiceId?: string }>(
      ctx,
      'POST',
      `/quotes/${id}/accept`,
      parse(pay, body),
    );
    await this.record(ctx, 'billing.quote_accepted', {
      quoteId: id,
      status: r.status,
      invoiceId: r.invoiceId ?? null,
    });
    this.refresh(ctx);
    return r;
  }

  @Post('invoices/:invoiceId/pay')
  @HttpCode(200)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  payInvoice(
    @Ctx() ctx: RequestContext,
    @Param('invoiceId') invoiceId: string,
    @Body() body: unknown,
  ) {
    return this.forward(ctx, 'POST', `/invoices/${parse(uuid, invoiceId)}/pay`, parse(pay, body));
  }

  @Get('invoices')
  @RequirePermission('tenant.billing.manage')
  invoices(@Ctx() ctx: RequestContext, @Query() query: unknown) {
    const q = parse(
      z.object({ status: z.enum(['open', 'paid', 'void', 'uncollectible']).optional() }),
      query,
    );
    return this.forward(ctx, 'GET', `/invoices${q.status ? `?status=${q.status}` : ''}`);
  }

  @Get('invoices/:invoiceId')
  @RequirePermission('tenant.billing.manage')
  invoice(@Ctx() ctx: RequestContext, @Param('invoiceId') invoiceId: string) {
    return this.forward(ctx, 'GET', `/invoices/${parse(uuid, invoiceId)}`);
  }

  /** Downgrades and cycle changes, from the next renewal. */
  @Post('change')
  @HttpCode(200)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async change(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(z.object({ planKey, cycle }), body);
    const r = await this.forward(ctx, 'POST', '/change', b);
    await this.record(ctx, 'billing.change_scheduled', b);
    return r;
  }

  @Post('cancel')
  @HttpCode(204)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async cancel(@Ctx() ctx: RequestContext) {
    await this.forward(ctx, 'POST', '/cancel');
    await this.record(ctx, 'billing.cancelled', {});
    this.refresh(ctx);
  }

  @Post('resume')
  @HttpCode(204)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async resume(@Ctx() ctx: RequestContext) {
    await this.forward(ctx, 'POST', '/resume');
    await this.record(ctx, 'billing.resumed', {});
    this.refresh(ctx);
  }

  @Post('payment-method/remove')
  @HttpCode(204)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async removeMethod(@Ctx() ctx: RequestContext) {
    await this.forward(ctx, 'POST', '/payment-method/remove');
    await this.record(ctx, 'billing.payment_method_removed', {});
  }

  @Post('coupon')
  @HttpCode(200)
  @RequirePermission('tenant.billing.manage')
  @NotDuringImpersonation()
  async coupon(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(z.object({ code: z.string().trim().min(3).max(30) }), body);
    const r = await this.forward(ctx, 'POST', '/coupon', b);
    await this.record(ctx, 'billing.coupon_applied', { code: b.code.toUpperCase() });
    return r;
  }
}
