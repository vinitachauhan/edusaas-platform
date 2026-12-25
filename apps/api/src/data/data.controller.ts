import { Body, Controller, Get, HttpCode, Inject, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { NotDuringImpersonation, RequirePermission } from '../authz/decorators';
import { forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { isOwner } from '../support/people';
import { TenantDb } from '../tenancy/tenant-db.service';
import { DataJobsService } from './data-jobs.service';
import { PrivacyService, privacyNumber } from './privacy.service';

const MANAGE = 'privacy.requests.manage';
const text = (max: number) => z.string().trim().min(1).max(max);
const kind = z.enum(['access', 'correction', 'erasure', 'grievance', 'nomination']);

interface TenantRequest {
  id: string;
  number: string;
  kind: string;
  status: string;
  jobId: string | null;
}

/**
 * The organisation's data page (ADR 0006 §10): full export (data.export), and deletion
 * with export, which only the owner can ask for and confirm (by typing the subdomain).
 * The requests themselves are tracked by the control plane.
 */
@Controller('v1/org/data')
export class OrgDataController {
  constructor(
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
    private readonly db: TenantDb,
    private readonly jobs: DataJobsService,
    private readonly audit: AuditService,
  ) {}

  private forward<T = unknown>(
    ctx: RequestContext,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
  ) {
    return this.controlPlane.support<T>(requireTenant(ctx).tenantId, method, path, body);
  }

  private async actor(ctx: RequestContext) {
    const userId = requireSession(ctx).userId;
    const u = await this.db.run(ctx, (trx) =>
      trx
        .selectFrom('identity.user_account')
        .select('display_name')
        .where('id', '=', userId)
        .executeTakeFirstOrThrow(),
    );
    return { userId, name: u.display_name };
  }

  private async requireOwner(ctx: RequestContext) {
    if (!(await this.db.run(ctx, (trx) => isOwner(trx, requireMember(ctx).membershipId))))
      throw forbidden('Only the organisation owner can do this');
  }

  @Get('requests')
  @RequirePermission('data.export')
  list(@Ctx() ctx: RequestContext) {
    return this.forward(ctx, 'GET', '/data-requests');
  }

  @Post('export')
  @RequirePermission('data.export')
  async export(@Ctx() ctx: RequestContext) {
    const r = await this.forward<{ id: string; number: string }>(
      ctx,
      'POST',
      '/data-requests/export',
      await this.actor(ctx),
    );
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'data.export_requested',
        { type: 'data_request', id: r.id },
        { number: r.number },
      ),
    );
    return r;
  }

  @Post('deletion')
  @RequirePermission('data.export')
  @NotDuringImpersonation()
  async deletion(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    await this.requireOwner(ctx);
    const b = parse(z.object({ confirmSubdomain: text(63) }), body);
    const r = await this.forward<{ id: string; number: string }>(
      ctx,
      'POST',
      '/data-requests/deletion',
      { ...(await this.actor(ctx)), confirmSubdomain: b.confirmSubdomain },
    );
    await this.db.run(ctx, (trx) =>
      this.audit.record(
        trx,
        ctx,
        'data.deletion_requested',
        { type: 'data_request', id: r.id },
        { number: r.number },
      ),
    );
    return r;
  }

  /** For a deletion staff recorded on the owner's behalf. */
  @Post('requests/:requestId/confirm')
  @HttpCode(200)
  @RequirePermission('data.export')
  @NotDuringImpersonation()
  async confirm(@Ctx() ctx: RequestContext, @Param('requestId') id: string, @Body() body: unknown) {
    await this.requireOwner(ctx);
    const b = parse(z.object({ subdomain: text(63) }), body);
    const rid = parse(uuid, id);
    const r = await this.forward(ctx, 'POST', `/data-requests/${rid}/confirm`, {
      ...(await this.actor(ctx)),
      subdomain: b.subdomain,
    });
    await this.db.run(ctx, (trx) =>
      this.audit.record(trx, ctx, 'data.deletion_confirmed', { type: 'data_request', id: rid }),
    );
    return r;
  }

  @Post('requests/:requestId/cancel')
  @HttpCode(200)
  @RequirePermission('data.export')
  @NotDuringImpersonation()
  async cancel(@Ctx() ctx: RequestContext, @Param('requestId') id: string) {
    await this.requireOwner(ctx);
    const rid = parse(uuid, id);
    const r = await this.forward(
      ctx,
      'POST',
      `/data-requests/${rid}/cancel`,
      await this.actor(ctx),
    );
    await this.db.run(ctx, (trx) =>
      this.audit.record(trx, ctx, 'data.deletion_cancelled', { type: 'data_request', id: rid }),
    );
    return r;
  }

  /** A 15-minute link to a finished export; every download is in the audit log. */
  @Post('requests/:requestId/download')
  @HttpCode(200)
  @RequirePermission('data.export')
  async download(@Ctx() ctx: RequestContext, @Param('requestId') id: string) {
    const rid = parse(uuid, id);
    const list = await this.forward<TenantRequest[]>(ctx, 'GET', '/data-requests');
    const r = list.find((x) => x.id === rid);
    if (!r || r.kind !== 'tenant_export' || !r.jobId) throw notFound('Export');
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const d = await this.jobs.downloadUrl(trx, r.jobId!, `${t.subdomain}-export-${r.number}.zip`);
      await this.audit.record(
        trx,
        ctx,
        'data.export_downloaded',
        { type: 'data_request', id: rid },
        { number: r.number },
      );
      return { url: d.url, expiresAt: d.expiresAt };
    });
  }
}

/**
 * Personal-data requests (DPDP, ADR 0006 §10). Anyone signed in can ask about
 * themselves ("Your data"); holders of privacy.requests.manage answer them.
 */
@Controller('v1/privacy')
export class PrivacyController {
  constructor(
    private readonly db: TenantDb,
    private readonly privacy: PrivacyService,
    private readonly jobs: DataJobsService,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- about me

  @Get('mine')
  mine(@Ctx() ctx: RequestContext) {
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.privacy_request')
        .selectAll()
        .where('subject_user_id', '=', userId)
        .orderBy('created_at', 'desc')
        .execute();
      return rows.map((r) => this.privacy.view(r));
    });
  }

  @Post('mine')
  @NotDuringImpersonation()
  async create(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    const b = parse(z.object({ kind, description: text(5000) }), body);
    const t = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const u = await trx
        .selectFrom('identity.user_account')
        .select(['display_name', 'email', 'phone'])
        .where('id', '=', userId)
        .executeTakeFirstOrThrow();
      const r = await this.privacy.create(trx, t.tenantId, ctx, {
        kind: b.kind,
        channel: 'self_service',
        subjectUserId: userId,
        subjectName: u.display_name,
        subjectContact: u.email ?? u.phone,
        submittedByUserId: userId,
        description: b.description,
      });
      return this.privacy.view(r);
    });
  }

  /** The person downloads the answer to their own access request. */
  @Post('mine/:privacyRequestId/download')
  @HttpCode(200)
  @NotDuringImpersonation()
  download(@Ctx() ctx: RequestContext, @Param('privacyRequestId') id: string) {
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const r = await this.privacy.load(trx, parse(uuid, id));
      if (r.subject_user_id !== userId || !r.data_job_id) throw notFound('Export');
      const d = await this.jobs.downloadUrl(
        trx,
        r.data_job_id,
        `my-data-${privacyNumber(r.number)}.zip`,
      );
      await this.audit.record(trx, ctx, 'privacy.export_downloaded', {
        type: 'privacy_request',
        id: r.id,
      });
      return { url: d.url, expiresAt: d.expiresAt };
    });
  }

  // ---------------------------------------------------------------- answering

  @Get('requests')
  @RequirePermission(MANAGE)
  list(@Ctx() ctx: RequestContext, @Query('status') status?: string) {
    this.authz.authorize(ctx, MANAGE, {});
    const s = parse(
      z.enum(['open', 'all', 'received', 'in_progress', 'completed', 'rejected']).default('open'),
      status,
    );
    return this.db.run(ctx, async (trx) => {
      let q = trx.selectFrom('app.privacy_request').selectAll();
      if (s === 'open') q = q.where('status', 'in', ['received', 'in_progress']);
      else if (s !== 'all') q = q.where('status', '=', s);
      const rows = await q.orderBy('due_at').limit(500).execute();
      return rows.map((r) => this.privacy.view(r));
    });
  }

  @Get('requests/:privacyRequestId')
  @RequirePermission(MANAGE)
  get(@Ctx() ctx: RequestContext, @Param('privacyRequestId') id: string) {
    this.authz.authorize(ctx, MANAGE, {});
    return this.db.run(ctx, async (trx) => {
      const r = await this.privacy.load(trx, parse(uuid, id));
      const events = await trx
        .selectFrom('app.privacy_request_event as e')
        .leftJoin('identity.user_account as u', 'u.id', 'e.actor_user_id')
        .select([
          'e.id',
          'e.kind',
          'e.actor_type',
          'e.data',
          'e.at',
          'u.display_name as actor_name',
        ])
        .where('e.request_id', '=', r.id)
        .orderBy('e.id')
        .execute();
      let job = null;
      if (r.data_job_id) {
        const j = await this.jobs.get(trx, r.data_job_id);
        job = {
          status: j.status,
          error: j.error,
          expiresAt: j.file_expires_at,
          deleted: !!j.file_deleted_at,
        };
      }
      return { ...this.privacy.view(r, events), job };
    });
  }

  /** Records a request received another way (letter, email to the school). */
  @Post('requests')
  @RequirePermission(MANAGE)
  record(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(
      z.object({
        kind,
        subjectMembershipId: uuid.nullable().default(null),
        subjectName: text(200),
        subjectContact: z.string().trim().max(254).nullable().default(null),
        description: text(5000),
      }),
      body,
    );
    const t = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      let subjectUserId: string | null = null;
      if (b.subjectMembershipId) {
        const m = await trx
          .selectFrom('app.membership')
          .select('user_id')
          .where('id', '=', b.subjectMembershipId)
          .executeTakeFirst();
        if (!m) throw notFound('Member');
        subjectUserId = m.user_id;
      }
      const r = await this.privacy.create(trx, t.tenantId, ctx, {
        kind: b.kind,
        channel: 'staff_recorded',
        subjectUserId,
        subjectName: b.subjectName,
        subjectContact: b.subjectContact,
        submittedByUserId: requireSession(ctx).userId,
        description: b.description,
      });
      return this.privacy.view(r);
    });
  }

  @Post('requests/:privacyRequestId/status')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  async setStatus(
    @Ctx() ctx: RequestContext,
    @Param('privacyRequestId') id: string,
    @Body() body: unknown,
  ) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(
      z.object({
        status: z.enum(['in_progress', 'completed', 'rejected']),
        response: z.string().trim().max(10_000).nullable().default(null),
      }),
      body,
    );
    const t = requireTenant(ctx);
    const rid = parse(uuid, id);
    const r = await this.db.run(ctx, (trx) =>
      this.privacy.setStatus(trx, t.tenantId, ctx, rid, b.status, b.response),
    );
    await this.privacy.reportForwarded(t.tenantId, r.controlRequestId, r.status);
    return this.get(ctx, rid);
  }

  @Post('requests/:privacyRequestId/export')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  async startExport(@Ctx() ctx: RequestContext, @Param('privacyRequestId') id: string) {
    this.authz.authorize(ctx, MANAGE, {});
    const t = requireTenant(ctx);
    const rid = parse(uuid, id);
    const job = await this.db.run(ctx, (trx) =>
      this.privacy.startExport(trx, t.tenantId, ctx, rid),
    );
    this.jobs.wake(t.tenantId, job.id);
    return { jobId: job.id };
  }

  @Post('requests/:privacyRequestId/export/download')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  downloadExport(@Ctx() ctx: RequestContext, @Param('privacyRequestId') id: string) {
    this.authz.authorize(ctx, MANAGE, {});
    return this.db.run(ctx, async (trx) => {
      const r = await this.privacy.load(trx, parse(uuid, id));
      if (!r.data_job_id) throw notFound('Export');
      const d = await this.jobs.downloadUrl(
        trx,
        r.data_job_id,
        `personal-data-${privacyNumber(r.number)}.zip`,
      );
      await this.audit.record(trx, ctx, 'privacy.export_downloaded', {
        type: 'privacy_request',
        id: r.id,
      });
      return { url: d.url, expiresAt: d.expiresAt };
    });
  }

  @Post('requests/:privacyRequestId/erase')
  @HttpCode(200)
  @RequirePermission(MANAGE)
  @NotDuringImpersonation()
  erase(@Ctx() ctx: RequestContext, @Param('privacyRequestId') id: string, @Body() body: unknown) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(z.object({ kept: text(2000) }), body);
    const t = requireTenant(ctx);
    return this.db.run(ctx, (trx) =>
      this.privacy.erase(trx, t.tenantId, ctx, parse(uuid, id), b.kept),
    );
  }

  @Get('settings')
  @RequirePermission(MANAGE)
  async settings(@Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, MANAGE, {});
    const t = await this.db.run(ctx, (trx) =>
      trx.selectFrom('app.tenant').select('privacy_due_days').executeTakeFirstOrThrow(),
    );
    return { dueDays: t.privacy_due_days };
  }

  @Patch('settings')
  @RequirePermission(MANAGE)
  async saveSettings(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    this.authz.authorize(ctx, MANAGE, {});
    const b = parse(z.object({ dueDays: z.number().int().min(1).max(90) }), body);
    await this.db.run(ctx, async (trx) => {
      await trx
        .updateTable('app.tenant')
        .set({ privacy_due_days: b.dueDays, updated_at: new Date() })
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'privacy.settings_changed',
        { type: 'tenant', id: requireTenant(ctx).tenantId },
        { dueDays: b.dueDays },
      );
    });
    return { dueDays: b.dueDays };
  }
}
