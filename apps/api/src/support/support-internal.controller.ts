import { Body, Controller, Get, HttpCode, Inject, Logger, Param, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { Internal } from '../authz/decorators';
import { conflict, notFound } from '../common/errors';
import { parse, uuid } from '../common/validation';
import { DataJobsService, DOWNLOAD_TTL_SECONDS } from '../data/data-jobs.service';
import { PrivacyService, privacyNumber } from '../data/privacy.service';
import { AUTH_DB, type RegionDb } from '../infra/database';
import { LoginService } from '../identity/login.service';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb } from '../tenancy/tenant-db.service';
import { owners, supportCounts } from './people';

const MAX_DELETE_KEEP_DAYS = 90;

/**
 * Control plane → region for support (ADR 0006): context for the support desk, people
 * for inbound matching, announcement email to owners, data jobs, forwarded DPDP requests.
 * Authenticated by the control plane's own service token.
 */
@Internal('control')
@Controller('internal/v1/platform')
export class SupportPlatformController {
  private readonly logger = new Logger('SupportInternal');

  constructor(
    private readonly db: TenantDb,
    @Inject(AUTH_DB) private readonly authDb: RegionDb,
    @Inject(LoginService) private readonly login: LoginService,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    private readonly jobs: DataJobsService,
    private readonly privacy: PrivacyService,
    private readonly audit: AuditService,
  ) {}

  /** Context panel and SLA timezone: counts and the owner's name only. */
  @Get('tenants/:tenantId/support-summary')
  supportSummary(@Param('tenantId') tenantId: string) {
    const id = parse(uuid, tenantId);
    return this.db.runAsPlatform(id, async (trx) => {
      const t = await trx
        .selectFrom('app.tenant')
        .select(['name', 'timezone', 'country'])
        .executeTakeFirst();
      if (!t) throw notFound('Tenant');
      const counts = await supportCounts(trx);
      const owner = (await owners(trx))[0];
      return {
        tenantId: id,
        name: t.name,
        timezone: t.timezone,
        country: t.country,
        ...counts,
        owner: owner ? { name: owner.display_name } : null,
      };
    });
  }

  /**
   * The tenants a person (matched by identifier HMAC in the control plane) belongs to here,
   * with whether they may contact support: inbound email and WhatsApp link to a tenant only
   * when there is exactly one.
   */
  @Get('support/people/:personId')
  async people(@Param('personId') personId: string) {
    const pid = parse(uuid, personId);
    const user = await this.authDb
      .selectFrom('identity.user_account')
      .select('id')
      .where('person_id', '=', pid)
      .executeTakeFirst();
    if (!user) return { memberships: [] };
    // Every database the person has memberships in (shared and dedicated, ADR 0015 section 2).
    const tenants = (await this.login.membershipsOf(pid)).map((m) => ({
      tenant_id: m.tenantId,
      name: m.name,
    }));
    const out = [];
    for (const t of tenants)
      out.push(
        await this.db.runAsPlatform(t.tenant_id, async (trx) => {
          const u = await trx
            .selectFrom('identity.user_account')
            .select(['display_name', 'email', 'phone'])
            .where('id', '=', user.id)
            .executeTakeFirstOrThrow();
          const roles = await trx
            .selectFrom('app.membership as m')
            .innerJoin('app.role_assignment as a', 'a.membership_id', 'm.id')
            .innerJoin('app.role as r', 'r.id', 'a.role_id')
            .leftJoin('app.role_permission as p', (j) =>
              j.onRef('p.role_id', '=', 'r.id').on('p.permission_key', '=', 'support.contact'),
            )
            .select(['r.name', 'p.permission_key'])
            .where('m.user_id', '=', user.id)
            .where('r.enabled', '=', true)
            .execute();
          return {
            tenantId: t.tenant_id,
            tenantName: t.name,
            userId: user.id,
            name: u.display_name,
            email: u.email,
            phone: u.phone,
            roles: [...new Set(roles.map((r) => r.name))],
            canContact: roles.some((r) => r.permission_key === 'support.contact'),
          };
        }),
      );
    return { memberships: out };
  }

  /** Emails a platform announcement to the tenant's owners. */
  @Post('tenants/:tenantId/announcements/deliver')
  @HttpCode(200)
  async deliver(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(
      z.object({
        announcementId: uuid,
        title: z.string().max(200),
        body: z.string().max(10_000),
        kind: z.string().max(20),
      }),
      body,
    );
    const list = await this.db.runAsPlatform(id, (trx) => owners(trx));
    let recipients = 0;
    for (const o of list) {
      if (!o.email) continue;
      await this.sender.send({
        channel: 'email',
        to: o.email,
        template: 'announcement',
        params: { name: o.display_name, title: b.title, body: b.body, kind: b.kind },
      });
      recipients++;
    }
    return { recipients };
  }

  /** Data-request notices to the owners (deletion scheduled, export ready...). */
  @Post('tenants/:tenantId/notify-owners')
  @HttpCode(200)
  async notifyOwners(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(
      z.object({ template: z.string().max(50), params: z.record(z.string(), z.string().max(500)) }),
      body,
    );
    const list = await this.db.runAsPlatform(id, (trx) => owners(trx));
    let sent = 0;
    for (const o of list)
      if (o.email) {
        await this.sender.send({
          channel: 'email',
          to: o.email,
          template: 'data_request_update',
          params: { ...b.params, event: b.template, name: o.display_name },
        });
        sent++;
      }
    return { sent };
  }

  // ---------------------------------------------------------------- data jobs

  @Post('tenants/:tenantId/data-jobs')
  async createJob(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(
      z.object({
        kind: z.enum(['tenant_export', 'tenant_deletion']),
        controlRequestId: uuid,
        requestedByUserId: uuid.nullable().default(null),
        exportJobId: uuid.nullable().optional(),
        keepExportDays: z.number().int().min(1).max(MAX_DELETE_KEEP_DAYS).optional(),
      }),
      body,
    );
    const job = await this.db.runAsPlatform(id, async (trx) => {
      const t = await trx.selectFrom('app.tenant').select('tenant_id').executeTakeFirst();
      if (!t) throw notFound('Tenant');
      const running = await trx
        .selectFrom('app.data_job')
        .select('id')
        .where('kind', '=', b.kind)
        .where('status', 'in', ['queued', 'running'])
        .executeTakeFirst();
      if (running)
        throw conflict(
          'job_running',
          'A job of this kind is already running for this organisation',
        );
      const j = await this.jobs.create(trx, id, {
        kind: b.kind,
        params:
          b.kind === 'tenant_deletion'
            ? { exportJobId: b.exportJobId ?? null, keepExportDays: b.keepExportDays ?? 30 }
            : {},
        requestedByUserId: b.requestedByUserId,
        controlRequestId: b.controlRequestId,
      });
      await this.audit.record(
        trx,
        null,
        b.kind === 'tenant_export' ? 'data.export_started' : 'data.deletion_started',
        { type: 'data_job', id: j.id },
        { controlRequestId: b.controlRequestId },
      );
      return j;
    });
    this.jobs.wake(id, job.id);
    return { jobId: job.id };
  }

  @Get('tenants/:tenantId/data-jobs/:jobId')
  async job(@Param('tenantId') tenantId: string, @Param('jobId') jobId: string) {
    const j = await this.db.runAsPlatform(parse(uuid, tenantId), (trx) =>
      this.jobs.get(trx, parse(uuid, jobId)),
    );
    return {
      status: j.status,
      error: j.error,
      result: j.result,
      file:
        j.file_key && j.file_expires_at
          ? {
              key: j.file_key,
              size: Number((j.result as { bytes?: number } | null)?.bytes ?? 0),
              sha256: String((j.result as { sha256?: string } | null)?.sha256 ?? ''),
              expiresAt: j.file_expires_at.toISOString(),
            }
          : null,
    };
  }

  /** A staff download (the control plane audits it too); recorded in the tenant's log. */
  @Post('tenants/:tenantId/data-jobs/:jobId/url')
  @HttpCode(200)
  async jobUrl(
    @Param('tenantId') tenantId: string,
    @Param('jobId') jobId: string,
    @Body() body: unknown,
  ) {
    const b = parse(
      z.object({ actor: z.object({ staffId: uuid, email: z.string().max(254) }) }),
      body,
    );
    return this.db.runAsPlatform(parse(uuid, tenantId), async (trx) => {
      const d = await this.jobs.downloadUrl(
        trx,
        parse(uuid, jobId),
        `export-${jobId.slice(0, 8)}.zip`,
      );
      await this.audit.record(
        trx,
        null,
        'data.export_downloaded',
        { type: 'data_job', id: jobId },
        { byStaff: b.actor.staffId },
      );
      return { url: d.url, expiresAt: d.expiresAt };
    });
  }

  /** A signed link to a ticket attachment for support staff. */
  @Post('files/url')
  @HttpCode(200)
  async fileUrl(@Body() body: unknown) {
    const b = parse(
      z.object({
        key: z
          .string()
          .regex(/^support\//)
          .max(500),
        name: z.string().max(200),
      }),
      body,
    );
    return {
      url: await this.storage.signedUrl(b.key, {
        expiresInSeconds: DOWNLOAD_TTL_SECONDS,
        filename: b.name,
      }),
    };
  }

  // ---------------------------------------------------------------- DPDP

  /** A request that reached EduSaaS directly, forwarded to the tenant's queue. */
  @Post('tenants/:tenantId/privacy-requests')
  async forward(@Param('tenantId') tenantId: string, @Body() body: unknown) {
    const id = parse(uuid, tenantId);
    const b = parse(
      z.object({
        controlRequestId: uuid,
        kind: z.enum(['access', 'correction', 'erasure', 'grievance', 'nomination']),
        subjectName: z.string().trim().min(1).max(200),
        subjectContact: z.string().trim().max(254).nullable(),
        description: z.string().trim().min(1).max(5000),
      }),
      body,
    );
    const r = await this.db.runAsPlatform(id, (trx) =>
      this.privacy.create(trx, id, null, {
        kind: b.kind,
        channel: 'forwarded',
        subjectUserId: null,
        subjectName: b.subjectName,
        subjectContact: b.subjectContact,
        submittedByUserId: null,
        description: b.description,
        controlRequestId: b.controlRequestId,
      }),
    );
    return { id: r.id, number: privacyNumber(r.number) };
  }

  /** Counts only, no personal data (the console's per-tenant DPDP view). */
  @Get('tenants/:tenantId/privacy-summary')
  privacySummary(@Param('tenantId') tenantId: string) {
    return this.db.runAsPlatform(parse(uuid, tenantId), async (trx) => {
      const rows = await trx
        .selectFrom('app.privacy_request')
        .select([
          'kind',
          sql<number>`count(*)::int`.as('n'),
          sql<number>`count(*) filter (where due_at < now())::int`.as('overdue'),
        ])
        .where('status', 'in', ['received', 'in_progress'])
        .groupBy('kind')
        .execute();
      return {
        open: rows.reduce((a, r) => a + r.n, 0),
        overdue: rows.reduce((a, r) => a + r.overdue, 0),
        byKind: Object.fromEntries(rows.map((r) => [r.kind, r.n])),
      };
    });
  }
}
