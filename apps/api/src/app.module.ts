import {
  type DynamicModule,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  type OnApplicationShutdown,
  type Provider,
  Inject,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Redis } from 'ioredis';
import { AssertionVerifier, ImpersonationVerifier } from '@edusaas/identity';
import { AdmissionsController } from './admissions/admissions.controller';
import { AttendanceChangesController } from './attendance/attendance-changes.controller';
import { AttendanceController } from './attendance/attendance.controller';
import { AttendanceService } from './attendance/attendance.service';
import { RecordingsController } from './attendance/recordings.controller';
import { AssessmentService } from './assessment/assessment.service';
import { AssessmentsController } from './assessment/assessments.controller';
import { GradingController } from './assessment/grading.controller';
import { MarksController } from './assessment/marks.controller';
import { OnlineTestsController } from './assessment/online-tests.controller';
import { ResultsController } from './assessment/results.controller';
import { AuditController } from './audit/audit.controller';
import { AuditService } from './audit/audit.service';
import { CertificatesController } from './certificates/certificates.controller';
import { ConsentController } from './consent/consent.controller';
import { BillingInternalController } from './billing/billing-internal.controller';
import { BillingController } from './billing/billing.controller';
import { AuthorizationService } from './authz/authorization.service';
import { PipelineGuard } from './authz/pipeline.guard';
import { ApiKeyAuthService } from './api-keys/api-key-auth.service';
import { ApiKeysController } from './api-keys/api-keys.controller';
import { DeviceAuthService } from './devices/device-auth.service';
import { DevicesController } from './devices/devices.controller';
import { HostelController } from './hostel/hostel.controller';
import { InventoryController } from './inventory/inventory.controller';
import { LibraryController } from './library/library.controller';
import { CanteenController } from './canteen/canteen.controller';
import { CanteenCounterController } from './canteen/canteen-counter.controller';
import { CanteenClockService } from './canteen/canteen-clock.service';
import { CanteenMoneyService } from './canteen/canteen-money.service';
import { CanteenService } from './canteen/canteen.service';
import { LiveHub } from './transport/live-hub';
import { TransportClockService } from './transport/transport-clock.service';
import { TransportController } from './transport/transport.controller';
import { TransportService } from './transport/transport.service';
import { OrgDataController, PrivacyController } from './data/data.controller';
import { DataJobsService } from './data/data-jobs.service';
import { FilesController } from './data/files.controller';
import { PrivacyService } from './data/privacy.service';
import { DelegationsController } from './delegations/delegations.controller';
import { API_ENV, type ApiEnv } from './env';
import { FeeEventsService } from './fees/fee-events.service';
import { FeesClockService } from './fees/fees-clock.service';
import { FeesService } from './fees/fees.service';
import { FeeSetupController } from './fees/fee-setup.controller';
import { FeeCollectionController } from './fees/fee-collection.controller';
import { FeeReportsController } from './fees/fee-reports.controller';
import { FinanceController } from './fees/finance.controller';
import { FEE_GATEWAYS, type FeeGatewayRegistry } from './fees/gateways';
import { LedgerService } from './fees/ledger.service';
import {
  DefaultFeeGatewayRegistry,
  FeeWebhooksController,
  SimulatedFeeGatewayController,
  SimulatedStore,
} from './fees/simulated-gateway';
import { FeatureFlags } from './flags/feature-flags.service';
import { HealthController } from './health/health.controller';
import { AccountsService } from './identity/accounts.service';
import { AuthController } from './identity/auth.controller';
import { IMPERSONATION_VERIFIER, ImpersonationService } from './identity/impersonation.service';
import { InternalController } from './identity/internal.controller';
import { LoginService } from './identity/login.service';
import { MeController } from './identity/me.controller';
import { MfaService } from './identity/mfa.service';
import { ASSERTION_VERIFIER, SessionsService } from './identity/sessions.service';
import {
  CONTROL_PLANE,
  type ControlPlaneClient,
  HttpControlPlaneClient,
} from './infra/control-plane.client';
import { DIRECTORY, type DirectoryClient, HttpDirectoryClient } from './infra/directory.client';
import { APP_DB, AUTH_DB, createRegionDb, type RegionDb } from './infra/database';
import type { PushSender } from '@edusaas/messaging';
import {
  MESSAGE_SENDER,
  type MessageSender,
  messageSenderFromEnv,
  PUSH_SENDER,
  pushSenderFromEnv,
  VAPID_KEYS,
  vapidFromEnv,
} from './infra/message-sender';
import { AudienceService } from './comms/audience.service';
import { CommsClockService } from './comms/comms-clock.service';
import { LiveClockService } from './live/live-clock.service';
import { LIVE_GATEWAY, type LiveGateway, liveGatewayFrom } from './live/live-gateway';
import { LiveController, LiveMediaController, LiveWebhookController } from './live/live.controller';
import { LiveService } from './live/live.service';
import { RecordingsService as LiveRecordingsService } from './live/recordings.service';
import { CreditsService } from './comms/credits.service';
import { EventsController } from './comms/events.controller';
import { MessagesController } from './comms/messages.controller';
import { MessagingController, MessagingInternalController } from './comms/messaging.controller';
import { NoticesController } from './comms/notices.controller';
import { UploadsController, UploadsService } from './comms/uploads';
import { DashboardController } from './dashboard/dashboard.controller';
import { LmsController } from './lms/lms.controller';
import { OperationsController } from './operations/operations.controller';
import { ReportsController } from './reports/reports.controller';
import { ReportsService } from './reports/reports.service';
import { MemoryRateLimiter, RATE_LIMITER, RedisRateLimiter } from './infra/rate-limiter';
import { type ObjectStorage, STORAGE, storageFrom } from './infra/storage';
import { ImportsController } from './imports/imports.controller';
import { HrController } from './hr/hr.controller';
import { HrService } from './hr/hr.service';
import { LeaveController } from './hr/leave.controller';
import { PayrollController } from './payroll/payroll.controller';
import { MembersController } from './members/members.controller';
import { MembersService } from './members/members.service';
import { NotificationsController } from './notifications/notifications.controller';
import { NotificationsService } from './notifications/notifications.service';
import { CalendarController } from './org/calendar.controller';
import { StructureController } from './org/structure.controller';
import { DocumentsController } from './people/documents.controller';
import { GuardiansController } from './people/guardians.controller';
import { PeopleService } from './people/people.service';
import { StaffController } from './people/staff.controller';
import { StudentsController } from './people/students.controller';
import { OrgController } from './org/org.controller';
import { PlatformInternalController } from './platform/platform-internal.controller';
import { TenantController } from './org/tenant.controller';
import { ProvisioningService } from './provisioning/provisioning.service';
import { RolesController } from './roles/roles.controller';
import { SignupController } from './signup/signup.controller';
import { SignupService } from './signup/signup.service';
import { SupportPlatformController } from './support/support-internal.controller';
import { SupportController } from './support/support.controller';
import { TenantDb } from './tenancy/tenant-db.service';
import { TenantResolver } from './tenancy/tenant-resolver.service';
import { TenantPools } from './tenancy/tenant-pools.service';
import { Lifecycle } from './infra/lifecycle';
import { LegalController } from './legal/legal.controller';
import {
  CustomDomainController,
  systemTxtLookup,
  TXT_LOOKUP,
  type TxtLookup,
} from './tenancy/custom-domain.controller';
import { SubstitutionsController } from './timetable/substitutions.controller';
import { TimetableController } from './timetable/timetable.controller';
import { TimetableService } from './timetable/timetable.service';
import { RegionExceptionFilter } from './infra/error-reporting';
import { accessLog, httpHardening } from './infra/http-hardening';

export interface AppOverrides {
  /** DNS TXT lookups for custom-domain verification (tests have no DNS). */
  txtLookup?: TxtLookup;
  directory?: DirectoryClient;
  controlPlane?: ControlPlaneClient;
  messageSender?: MessageSender;
  pushSender?: PushSender;
  storage?: ObjectStorage;
  feeGateways?: FeeGatewayRegistry;
  liveGateway?: LiveGateway;
}

const REDIS = Symbol('REDIS');

/**
 * Root module. Feature modules talk to each other only through exported
 * services; they are kept in one Nest module until a boundary needs enforcing.
 */
@Module({})
export class AppModule implements OnApplicationShutdown, NestModule {
  constructor(
    @Inject(APP_DB) private readonly appDb: RegionDb,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(REDIS) private readonly redis: Redis | null,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(httpHardening, ...(this.env.ACCESS_LOG ? [accessLog] : [])).forRoutes('*');
  }

  static register(env: ApiEnv, overrides: AppOverrides = {}): DynamicModule {
    const providers: Provider[] = [
      { provide: API_ENV, useValue: env },
      { provide: TXT_LOOKUP, useValue: overrides.txtLookup ?? systemTxtLookup },
      {
        provide: APP_DB,
        useFactory: () =>
          createRegionDb(env.DATABASE_URL, `edusaas-api-${env.REGION}`, env.DATABASE_POOL_MAX),
      },
      {
        provide: AUTH_DB,
        useFactory: () =>
          createRegionDb(
            env.DATABASE_AUTH_URL,
            `edusaas-auth-${env.REGION}`,
            env.DATABASE_POOL_MAX,
          ),
      },
      {
        provide: REDIS,
        useFactory: () =>
          env.REDIS_URL
            ? new Redis(env.REDIS_URL, { lazyConnect: false, maxRetriesPerRequest: 2 })
            : null,
      },
      {
        provide: RATE_LIMITER,
        inject: [REDIS],
        useFactory: (redis: Redis | null) =>
          redis ? new RedisRateLimiter(redis) : new MemoryRateLimiter(),
      },
      { provide: MESSAGE_SENDER, useValue: overrides.messageSender ?? messageSenderFromEnv(env) },
      { provide: VAPID_KEYS, useFactory: () => vapidFromEnv(env) },
      {
        provide: PUSH_SENDER,
        inject: [VAPID_KEYS],
        useFactory: (keys: ReturnType<typeof vapidFromEnv>) =>
          overrides.pushSender ?? pushSenderFromEnv(env, keys),
      },
      CreditsService,
      {
        provide: DIRECTORY,
        useValue:
          overrides.directory ??
          new HttpDirectoryClient(env.AUTH_EDGE_URL, env.INTERNAL_SERVICE_TOKEN),
      },
      {
        provide: ASSERTION_VERIFIER,
        useFactory: () => AssertionVerifier.fromPem(env.EDGE_ASSERTION_PUBLIC_KEY, env.REGION),
      },
      {
        provide: CONTROL_PLANE,
        useValue:
          overrides.controlPlane ??
          new HttpControlPlaneClient(env.CONTROL_PLANE_URL, env.CONTROL_PLANE_SERVICE_TOKEN),
      },
      {
        provide: IMPERSONATION_VERIFIER,
        useFactory: () =>
          ImpersonationVerifier.fromPem(env.CONTROL_ASSERTION_PUBLIC_KEY, env.REGION),
      },
      AccountsService,
      MfaService,
      ImpersonationService,
      FeatureFlags,
      SessionsService,
      LoginService,
      TenantPools,
      Lifecycle,
      TenantResolver,
      TenantDb,
      AuthorizationService,
      AuditService,
      ProvisioningService,
      SignupService,
      { provide: STORAGE, useFactory: () => overrides.storage ?? storageFrom(env) },
      DataJobsService,
      PrivacyService,
      MembersService,
      PeopleService,
      NotificationsService,
      TimetableService,
      AttendanceService,
      AssessmentService,
      LedgerService,
      {
        provide: FEE_GATEWAYS,
        inject: [TenantDb],
        useFactory: (db: TenantDb) =>
          overrides.feeGateways ?? new DefaultFeeGatewayRegistry(env, new SimulatedStore(db)),
      },
      FeesService,
      FeeEventsService,
      FeesClockService,
      AudienceService,
      UploadsService,
      ReportsService,
      CommsClockService,
      { provide: LIVE_GATEWAY, useFactory: () => overrides.liveGateway ?? liveGatewayFrom(env) },
      LiveService,
      LiveRecordingsService,
      LiveClockService,
      HrService,
      DeviceAuthService,
      ApiKeyAuthService,
      {
        provide: LiveHub,
        inject: [REDIS],
        useFactory: (redis: Redis | null) => new LiveHub(redis),
      },
      TransportService,
      TransportClockService,
      CanteenMoneyService,
      CanteenService,
      CanteenClockService,
      { provide: APP_GUARD, useClass: PipelineGuard },
      { provide: APP_FILTER, useClass: RegionExceptionFilter },
    ];
    return {
      module: AppModule,
      controllers: [
        HealthController,
        InternalController,
        PlatformInternalController,
        BillingInternalController,
        SignupController,
        BillingController,
        AuthController,
        MeController,
        TenantController,
        OrgController,
        RolesController,
        MembersController,
        DelegationsController,
        AuditController,
        SupportController,
        SupportPlatformController,
        OrgDataController,
        PrivacyController,
        FilesController,
        StructureController,
        CalendarController,
        StudentsController,
        GuardiansController,
        StaffController,
        DocumentsController,
        ImportsController,
        AdmissionsController,
        CertificatesController,
        ConsentController,
        TimetableController,
        SubstitutionsController,
        AttendanceController,
        AttendanceChangesController,
        RecordingsController,
        NotificationsController,
        GradingController,
        AssessmentsController,
        MarksController,
        ResultsController,
        OnlineTestsController,
        FeeSetupController,
        FeeCollectionController,
        FeeReportsController,
        FinanceController,
        FeeWebhooksController,
        SimulatedFeeGatewayController,
        UploadsController,
        NoticesController,
        MessagesController,
        MessagingController,
        MessagingInternalController,
        EventsController,
        LmsController,
        OperationsController,
        DashboardController,
        ReportsController,
        LiveController,
        HrController,
        LeaveController,
        PayrollController,
        DevicesController,
        ApiKeysController,
        CustomDomainController,
        LegalController,
        TransportController,
        HostelController,
        LibraryController,
        CanteenController,
        CanteenCounterController,
        InventoryController,
        LiveWebhookController,
        LiveMediaController,
      ],
      providers,
      exports: [
        ProvisioningService,
        TenantDb,
        MESSAGE_SENDER,
        PUSH_SENDER,
        DataJobsService,
        NotificationsService,
        STORAGE,
        LIVE_GATEWAY,
        LiveService,
        LiveClockService,
        TransportClockService,
        LiveHub,
      ],
    };
  }

  async onApplicationShutdown() {
    await Promise.allSettled([this.appDb.destroy(), this.authDb.destroy(), this.redis?.quit()]);
  }
}
