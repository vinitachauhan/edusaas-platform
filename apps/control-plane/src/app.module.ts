import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { createDb, type GlobalDatabase } from '@edusaas/db';
import { AppExceptionFilter, MemoryRateLimiter } from '@edusaas/http';
import { ImpersonationSigner, SsoRegistry, ssoConfigsFrom } from '@edusaas/identity';
import { AuditController } from './audit/audit.controller';
import { PlatformAudit } from './audit/platform-audit.service';
import { StaffAuthController } from './auth/staff-auth.controller';
import { StaffAuthService } from './auth/staff-auth.service';
import { StaffMfa } from './auth/staff-mfa.service';
import { StaffSessions } from './auth/staff-sessions.service';
import { AnalyticsService } from './billing/analytics.service';
import {
  BillingAdminController,
  TenantBillingAdminController,
} from './billing/billing-admin.controller';
import { BillingAdminService } from './billing/billing-admin.service';
import { BillingInternalController } from './billing/billing-internal.controller';
import { CatalogueService } from './billing/catalogue.service';
import { BillingClockService } from './billing/clock.service';
import { BillingNotifier, EntitlementsPusher } from './billing/effects.service';
import { FxService } from './billing/fx.service';
import type { PaymentGateway, TaxCalculator } from './billing/gateways/gateway';
import {
  BILLING_CLOCK,
  BILLING_SENDER,
  type BillingClock,
  type BillingSender,
  FX_PROVIDER,
  FrankfurterProvider,
  type FxProvider,
  GATEWAYS,
  GatewayRegistry,
  systemClock,
} from './billing/infra';
import { InvoiceService } from './billing/invoices.service';
import { sendersFromEnv } from './infra/messaging';
import { CreditGrantsService } from './billing/credits.service';
import { SubscriptionsService } from './billing/subscriptions.service';
import { TaxService } from './billing/tax.service';
import { SimulatedGatewayController, WebhooksController } from './billing/webhooks.controller';
import { WebhookService } from './billing/webhooks.service';
import { BreakGlassController } from './breakglass/breakglass.controller';
import { CONTROL_ENV, type ControlEnv } from './env';
import { FlagsController, FlagsInternalController } from './flags/flags.controller';
import { FlagsService } from './flags/flags.service';
import { HealthController } from './health/health.controller';
import {
  ImpersonationController,
  ImpersonationInternalController,
} from './impersonation/impersonation.controller';
import { ImpersonationService } from './impersonation/impersonation.service';
import { RegionClient } from './infra/region.client';
import { StaffGuard } from './infra/staff.guard';
import {
  CONTROL_DB,
  type ControlDb,
  IMPERSONATION_SIGNER,
  RATE_LIMITER,
  SSO_REGISTRY,
} from './infra/tokens';
import { AccessService } from './staff/access.service';
import { RolesController } from './staff/roles.controller';
import { StaffController } from './staff/staff.controller';
import { AnnouncementsService } from './support/announcements.service';
import { SupportClockService } from './support/clock.service';
import {
  AnnouncementsController,
  KbAdminController,
  KbAgentController,
  PublicContentController,
  StatusAdminController,
} from './support/content.controller';
import { DataRequestsController } from './support/data-requests.controller';
import { DataRequestsService } from './support/data-requests.service';
import { EscalationService } from './support/escalation.service';
import { InboundService } from './support/inbound.service';
import {
  ERROR_LOOKUP,
  type ErrorLookup,
  ISSUE_TRACKER,
  type IssueTracker,
  SentryLookup,
  SUPPORT_SENDER,
  type SupportSender,
  trackerFrom,
} from './support/infra';
import { KbService } from './support/kb.service';
import { SlaService } from './support/sla.service';
import { StatusService } from './support/status.service';
import { SupportAdminService } from './support/support-admin.service';
import { SupportInternalController } from './support/support-internal.controller';
import { CsatController, SupportWebhooksController } from './support/support-webhooks.controller';
import { SupportController } from './support/support.controller';
import { TenantInfoService } from './support/tenant-info.service';
import { TicketsService } from './support/tickets.service';
import { TenantsController } from './tenants/tenants.controller';

export interface ControlOverrides {
  sso?: SsoRegistry;
  /** Tests move time forward to exercise trials, renewals and dunning. */
  clock?: BillingClock;
  gateways?: { razorpay?: PaymentGateway; stripe?: PaymentGateway; tax?: TaxCalculator | null };
  fx?: FxProvider;
  billingSender?: BillingSender;
  /** Tests read what support would have sent. */
  supportSender?: SupportSender;
  /** Tests point escalation at a fake Linear/Jira; `null` means no tracker. */
  tracker?: IssueTracker | null;
  errors?: ErrorLookup;
}

/** The Admin console API (ADR 0004). */
@Module({})
export class AppModule implements OnApplicationShutdown {
  constructor(@Inject(CONTROL_DB) private readonly db: ControlDb) {}

  static register(env: ControlEnv, overrides: ControlOverrides = {}): DynamicModule {
    let built: ReturnType<typeof sendersFromEnv> | undefined;
    const senders = () => (built ??= sendersFromEnv(env));
    const sso =
      overrides.sso ??
      new SsoRegistry(
        ssoConfigsFrom(
          {
            google: {
              clientId: env.SSO_GOOGLE_CLIENT_ID,
              clientSecret: env.SSO_GOOGLE_CLIENT_SECRET,
              issuer: env.SSO_GOOGLE_ISSUER,
            },
            microsoft: {
              clientId: env.SSO_MICROSOFT_CLIENT_ID,
              clientSecret: env.SSO_MICROSOFT_CLIENT_SECRET,
              issuer: env.SSO_MICROSOFT_ISSUER,
            },
          },
          (p) => new URL(`/v1/auth/sso/${p}/callback`, env.CONTROL_PLANE_PUBLIC_URL).toString(),
          env.APP_ENV === 'local',
        ),
      );
    return {
      module: AppModule,
      controllers: [
        HealthController,
        StaffAuthController,
        StaffController,
        RolesController,
        TenantsController,
        FlagsController,
        FlagsInternalController,
        ImpersonationController,
        ImpersonationInternalController,
        BreakGlassController,
        AuditController,
        BillingAdminController,
        TenantBillingAdminController,
        BillingInternalController,
        WebhooksController,
        SimulatedGatewayController,
        SupportController,
        KbAdminController,
        KbAgentController,
        AnnouncementsController,
        StatusAdminController,
        PublicContentController,
        DataRequestsController,
        SupportInternalController,
        SupportWebhooksController,
        CsatController,
      ],
      providers: [
        { provide: CONTROL_ENV, useValue: env },
        {
          provide: CONTROL_DB,
          useFactory: () =>
            createDb<GlobalDatabase>({
              connectionString: env.CONTROL_DATABASE_URL,
              applicationName: 'edusaas-control-plane',
            }),
        },
        // Redis-backed limits arrive with deployment (Phase 13); one instance runs until then.
        { provide: RATE_LIMITER, useValue: new MemoryRateLimiter() },
        { provide: SSO_REGISTRY, useValue: sso },
        {
          provide: IMPERSONATION_SIGNER,
          useFactory: () => ImpersonationSigner.fromPem(env.CONTROL_ASSERTION_PRIVATE_KEY),
        },
        RegionClient,
        PlatformAudit,
        AccessService,
        StaffSessions,
        StaffMfa,
        StaffAuthService,
        FlagsService,
        ImpersonationService,
        { provide: BILLING_CLOCK, useValue: overrides.clock ?? systemClock },
        { provide: GATEWAYS, useValue: new GatewayRegistry(env, overrides.gateways) },
        {
          provide: FX_PROVIDER,
          useValue: overrides.fx ?? new FrankfurterProvider(env.FX_PROVIDER_URL),
        },
        // Email, SMS and WhatsApp through the platform's providers (ADR 0011 §4).
        { provide: BILLING_SENDER, useValue: overrides.billingSender ?? senders().billing },
        CatalogueService,
        FxService,
        TaxService,
        InvoiceService,
        EntitlementsPusher,
        BillingNotifier,
        CreditGrantsService,
        SubscriptionsService,
        WebhookService,
        BillingClockService,
        BillingAdminService,
        AnalyticsService,
        // Support (ADR 0006), through the same providers.
        { provide: SUPPORT_SENDER, useValue: overrides.supportSender ?? senders().support },
        {
          provide: ISSUE_TRACKER,
          useValue: overrides.tracker !== undefined ? overrides.tracker : trackerFrom(env),
        },
        { provide: ERROR_LOOKUP, useValue: overrides.errors ?? new SentryLookup(env) },
        SlaService,
        TenantInfoService,
        TicketsService,
        EscalationService,
        InboundService,
        KbService,
        AnnouncementsService,
        StatusService,
        DataRequestsService,
        SupportAdminService,
        SupportClockService,
        { provide: APP_GUARD, useClass: StaffGuard },
        { provide: APP_FILTER, useClass: AppExceptionFilter },
      ],
      exports: [
        ImpersonationService,
        AccessService,
        SubscriptionsService,
        CreditGrantsService,
        BillingClockService,
        SupportClockService,
        CONTROL_DB,
      ],
    };
  }

  async onApplicationShutdown() {
    await this.db.destroy();
  }
}
