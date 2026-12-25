import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import type { DataRequestFile, DataRequestKind, DataRequestStatus } from '@edusaas/db';
import { AppError, badRequest, conflict, forbidden, notFound } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { BILLING_CLOCK, type BillingClock } from '../billing/infra';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { RegionClient, type Region } from '../infra/region.client';

export const requestNumber = (n: string | number) => `DR-${String(n).padStart(6, '0')}`;

const OPEN: DataRequestStatus[] = [
  'received',
  'awaiting_confirmation',
  'awaiting_approval',
  'scheduled',
  'in_progress',
];

type Requester = { staff: StaffContext } | { user: { userId: string; name: string } };

interface JobReport {
  jobId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  file?: DataRequestFile | null;
  error?: string | null;
  result?: Record<string, unknown> | null;
}

/**
 * Data requests (ADR 0006 §10): full tenant export, tenant deletion with export, and DPDP
 * requests that reach us and are forwarded to the tenant (the data fiduciary).
 */
@Injectable()
export class DataRequestsService {
  private readonly logger = new Logger('DataRequests');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(BILLING_CLOCK) private readonly clock: BillingClock,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  private async setting(key: string, fallback: number): Promise<number> {
    const r = await this.db
      .selectFrom('platform.support_setting')
      .select('value')
      .where('key', '=', key)
      .executeTakeFirst();
    return typeof r?.value === 'number' ? r.value : fallback;
  }

  private async tenant(tenantId: string) {
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'region', 'name', 'subdomain', 'status'])
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (!t || t.status === 'deleted') throw notFound('Organisation');
    return t;
  }

  async load(id: string) {
    const r = await this.db
      .selectFrom('platform.data_request')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!r) throw notFound('Data request');
    return r;
  }

  private async event(
    requestId: string,
    kind: string,
    actor: string | null,
    data: Record<string, unknown> = {},
  ) {
    await this.db
      .insertInto('platform.data_request_event')
      .values({
        request_id: requestId,
        kind,
        actor_staff_id: actor,
        data: JSON.stringify(data) as never,
        at: this.clock.now(),
      })
      .execute();
  }

  private async move(
    id: string,
    status: DataRequestStatus,
    patch: Record<string, unknown>,
    actor: string | null,
    data: Record<string, unknown> = {},
  ) {
    await this.db
      .updateTable('platform.data_request')
      .set({ ...patch, status, updated_at: this.clock.now() })
      .where('id', '=', id)
      .execute();
    await this.event(id, status, actor, data);
  }

  private async insert(
    kind: DataRequestKind,
    tenantId: string,
    region: Region,
    by: Requester,
    details: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) {
    const now = this.clock.now();
    const due = new Date(
      now.getTime() + (await this.setting('data_request_due_days', 30)) * 86_400_000,
    );
    const row = await this.db
      .insertInto('platform.data_request')
      .values({
        tenant_id: tenantId,
        region,
        kind,
        status: 'received',
        requested_by_staff_id: 'staff' in by ? by.staff.staffId : null,
        requested_by_user_id: 'user' in by ? by.user.userId : null,
        requester_name: 'staff' in by ? `${by.staff.displayName} (EduSaaS staff)` : by.user.name,
        due_at: due,
        details: JSON.stringify(details) as never,
        created_at: now,
        updated_at: now,
        ...extra,
      } as never)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.event(row.id, 'received', 'staff' in by ? by.staff.staffId : null, {
      by: 'staff' in by ? 'staff' : 'tenant_user',
    });
    return row;
  }

  private async startJob(
    r: { id: string; tenant_id: string; region: Region },
    kind: 'tenant_export' | 'tenant_deletion',
    requestedByUserId: string | null,
    extra: { exportJobId?: string | null; keepExportDays?: number } = {},
  ) {
    const job = await this.regions.call<{ jobId: string }>(
      r.region,
      'POST',
      `/internal/v1/platform/tenants/${r.tenant_id}/data-jobs`,
      {
        kind,
        controlRequestId: r.id,
        requestedByUserId,
        ...extra,
      },
    );
    return job.jobId;
  }

  // ------------------------------------------------------------------ export

  async requestExport(tenantId: string, by: Requester) {
    const t = await this.tenant(tenantId);
    const busy = await this.db
      .selectFrom('platform.data_request')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('kind', '=', 'tenant_export')
      .where('status', '=', 'in_progress')
      .executeTakeFirst();
    if (busy)
      throw conflict('export_running', 'An export for this organisation is already being prepared');
    const r = await this.insert('tenant_export', tenantId, t.region, by);
    try {
      const jobId = await this.startJob(r, 'tenant_export', 'user' in by ? by.user.userId : null);
      await this.move(
        r.id,
        'in_progress',
        { region_job_id: jobId },
        'staff' in by ? by.staff.staffId : null,
        { jobId },
      );
    } catch (e) {
      await this.move(r.id, 'failed', {}, null, { error: (e as Error).message });
      throw e;
    }
    if ('staff' in by)
      await this.audit.record(by.staff, {
        action: 'data_request.export_requested',
        target: { type: 'data_request', id: r.id },
        tenantId,
      });
    return this.view(r.id);
  }

  /** Region callback: a data job finished. */
  async jobFinished(tenantId: string, requestId: string, j: JobReport) {
    const r = await this.load(requestId);
    if (r.tenant_id !== tenantId || r.region_job_id !== j.jobId) throw notFound('Data request');
    if (r.status !== 'in_progress') return { ok: true };
    if (r.kind === 'tenant_export') {
      if (j.status === 'succeeded')
        await this.move(
          r.id,
          'completed',
          {
            file: j.file ? (JSON.stringify(j.file) as never) : null,
            completed_at: this.clock.now(),
          },
          null,
          { result: j.result ?? {} },
        );
      else await this.move(r.id, 'failed', {}, null, { error: j.error ?? j.status });
      // A deletion waiting on this export moves on.
      const deletion = await this.db
        .selectFrom('platform.data_request')
        .selectAll()
        .where('export_request_id', '=', r.id)
        .where('kind', '=', 'tenant_deletion')
        .where('status', '=', 'in_progress')
        .executeTakeFirst();
      if (deletion) {
        if (j.status !== 'succeeded')
          await this.move(deletion.id, 'failed', {}, null, {
            error: 'The export made before deletion failed',
          });
        else
          await this.move(
            deletion.id,
            deletion.confirmed_at ? 'awaiting_approval' : 'awaiting_confirmation',
            {},
            null,
            { exportRequest: requestNumber(r.number) },
          );
      }
      return { ok: true };
    }
    if (r.kind === 'tenant_deletion') {
      if (j.status !== 'succeeded') {
        await this.move(r.id, 'failed', {}, null, { error: j.error ?? j.status });
        return { ok: true };
      }
      await this.finishDeletion(r.id, r.tenant_id);
    }
    return { ok: true };
  }

  /** A signed, short-lived download URL from the region; audited. */
  async downloadUrl(me: StaffContext, id: string) {
    const r = await this.load(id);
    if (r.kind !== 'tenant_export' || r.status !== 'completed' || !r.region_job_id)
      throw conflict('not_ready', 'This export has no file');
    // The region decides whether the file still exists (its own clock and sweeper).
    if (!r.file) throw conflict('not_ready', 'This export has no file');
    const u = await this.regions.call<{ url: string; expiresAt: string }>(
      r.region,
      'POST',
      `/internal/v1/platform/tenants/${r.tenant_id}/data-jobs/${r.region_job_id}/url`,
      {
        actor: { staffId: me.staffId, email: me.email },
      },
    );
    await this.audit.record(me, {
      action: 'data_request.export_downloaded',
      target: { type: 'data_request', id },
      tenantId: r.tenant_id,
    });
    await this.event(id, 'downloaded', me.staffId);
    return u;
  }

  // ------------------------------------------------------------------ deletion

  /**
   * Deletion with export: a fresh full export first, the owner's confirmation (typing the
   * subdomain), a second staff member's approval, then a cooling-off period (ADR 0006 §10).
   */
  async requestDeletion(tenantId: string, by: Requester, confirmSubdomain: string | null) {
    const t = await this.tenant(tenantId);
    const pending = await this.db
      .selectFrom('platform.data_request')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('kind', '=', 'tenant_deletion')
      .where('status', 'in', OPEN)
      .executeTakeFirst();
    if (pending)
      throw conflict(
        'deletion_pending',
        'A deletion request for this organisation is already open',
      );
    const confirmed = 'user' in by && confirmSubdomain !== null;
    if (confirmed && confirmSubdomain!.trim().toLowerCase() !== t.subdomain)
      throw badRequest(
        'confirmation_mismatch',
        'Type your organisation’s web address exactly to confirm',
      );
    const exportReq = await this.requestExport(tenantId, by);
    const r = await this.insert(
      'tenant_deletion',
      tenantId,
      t.region,
      by,
      {},
      {
        export_request_id: exportReq.id,
        confirmed_at: confirmed ? this.clock.now() : null,
      },
    );
    await this.move(r.id, 'in_progress', {}, 'staff' in by ? by.staff.staffId : null, {
      phase: 'export',
      exportRequest: exportReq.number,
    });
    if ('staff' in by)
      await this.audit.record(by.staff, {
        action: 'data_request.deletion_requested',
        target: { type: 'data_request', id: r.id },
        tenantId,
      });
    // The export may already have finished (fast, small tenants).
    const ex = await this.load(exportReq.id);
    if (ex.status === 'completed')
      await this.move(r.id, confirmed ? 'awaiting_approval' : 'awaiting_confirmation', {}, null);
    return this.view(r.id);
  }

  async confirmDeletion(
    tenantId: string,
    id: string,
    user: { userId: string; name: string },
    subdomain: string,
  ) {
    const r = await this.load(id);
    const t = await this.tenant(tenantId);
    if (r.tenant_id !== tenantId || r.kind !== 'tenant_deletion') throw notFound('Data request');
    if (subdomain.trim().toLowerCase() !== t.subdomain)
      throw badRequest(
        'confirmation_mismatch',
        'Type your organisation’s web address exactly to confirm',
      );
    if (r.confirmed_at) return this.view(id);
    const now = this.clock.now();
    await this.db
      .updateTable('platform.data_request')
      .set({ confirmed_at: now, updated_at: now })
      .where('id', '=', id)
      .execute();
    await this.event(id, 'confirmed', null, { by: user.name });
    if (r.status === 'awaiting_confirmation') await this.move(id, 'awaiting_approval', {}, null);
    return this.view(id);
  }

  async approveDeletion(me: StaffContext, id: string) {
    const r = await this.load(id);
    if (r.kind !== 'tenant_deletion' || r.status !== 'awaiting_approval')
      throw conflict('not_awaiting_approval', 'This request is not waiting for approval');
    if (r.requested_by_staff_id === me.staffId)
      throw forbidden('Someone other than the person who recorded the request must approve it');
    const days = await this.setting('deletion_cooloff_days', 14);
    const scheduledFor = new Date(this.clock.now().getTime() + days * 86_400_000);
    await this.move(
      id,
      'scheduled',
      {
        approved_by_staff_id: me.staffId,
        approved_at: this.clock.now(),
        scheduled_for: scheduledFor,
      },
      me.staffId,
      { scheduledFor },
    );
    await this.audit.record(me, {
      action: 'data_request.deletion_approved',
      target: { type: 'data_request', id },
      tenantId: r.tenant_id,
      metadata: { scheduledFor },
    });
    await this.notifyOwners(r.region, r.tenant_id, 'deletion_scheduled', {
      date: scheduledFor.toISOString().slice(0, 10),
      number: requestNumber(r.number),
    });
    return this.view(id);
  }

  async cancel(by: Requester, id: string, tenantId?: string) {
    const r = await this.load(id);
    if (tenantId && r.tenant_id !== tenantId) throw notFound('Data request');
    if (
      !OPEN.includes(r.status) ||
      (r.kind === 'tenant_deletion' &&
        r.status === 'in_progress' &&
        (r.details as { phase?: string }).phase === 'deleting')
    )
      throw conflict('not_cancellable', 'This request can no longer be cancelled');
    if (r.kind === 'tenant_export')
      throw conflict('not_cancellable', 'An export cannot be cancelled; it expires on its own');
    await this.move(
      id,
      'cancelled',
      { cancelled_at: this.clock.now() },
      'staff' in by ? by.staff.staffId : null,
      { by: 'staff' in by ? 'staff' : by.user.name },
    );
    if ('staff' in by)
      await this.audit.record(by.staff, {
        action: 'data_request.cancelled',
        target: { type: 'data_request', id },
        tenantId: r.tenant_id,
      });
    return this.view(id);
  }

  /** Clock: scheduled deletions whose day has come start their region job. */
  async runDueDeletions(): Promise<number> {
    const due = await this.db
      .selectFrom('platform.data_request')
      .selectAll()
      .where('kind', '=', 'tenant_deletion')
      .where('status', '=', 'scheduled')
      .where('scheduled_for', '<=', this.clock.now())
      .execute();
    const keepExportDays = await this.setting('deleted_export_retention_days', 30);
    for (const r of due) {
      try {
        const exportJobId = r.export_request_id
          ? (await this.load(r.export_request_id)).region_job_id
          : null;
        const jobId = await this.startJob(r, 'tenant_deletion', null, {
          exportJobId,
          keepExportDays,
        });
        await this.db
          .updateTable('platform.data_request')
          .set({
            status: 'in_progress',
            region_job_id: jobId,
            details: JSON.stringify({ ...(r.details as object), phase: 'deleting' }) as never,
            updated_at: this.clock.now(),
          })
          .where('id', '=', r.id)
          .execute();
        await this.event(r.id, 'deleting', null, { jobId });
      } catch (e) {
        this.logger.error(
          `Starting deletion ${requestNumber(r.number)} failed: ${(e as Error).message}`,
        );
      }
    }
    return due.length;
  }

  private async finishDeletion(id: string, tenantId: string) {
    const now = this.clock.now();
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('platform.tenant_directory')
        .set({ status: 'deleted', subscription_state: 'deleted', updated_at: now } as never)
        .where('tenant_id', '=', tenantId)
        .execute();
      const sub = await trx
        .selectFrom('platform.subscription')
        .select(['id', 'state'])
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      if (sub) {
        await trx
          .updateTable('platform.subscription')
          .set({ state: 'deleted', updated_at: now } as never)
          .where('id', '=', sub.id)
          .execute();
        await trx
          .insertInto('platform.billing_event')
          .values({
            tenant_id: tenantId,
            subscription_id: sub.id,
            kind: 'state',
            from_state: sub.state,
            to_state: 'deleted',
            reason: 'tenant_deleted',
            metadata: JSON.stringify({ request: id }),
          })
          .execute();
      }
      // Invoices, credit notes and payments stay (tax records); open tickets close.
      await trx
        .updateTable('platform.ticket')
        .set({ status: 'closed', closed_at: now, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('status', '!=', 'closed')
        .execute();
      await trx
        .updateTable('platform.data_request')
        .set({ status: 'completed', completed_at: now, updated_at: now })
        .where('id', '=', id)
        .execute();
    });
    await this.event(id, 'completed', null);
    await this.audit.record(null, {
      action: 'tenant.deleted',
      target: { type: 'tenant', id: tenantId },
      tenantId,
      metadata: { request: id },
    });
  }

  // ------------------------------------------------------------------ DPDP forward

  /** A DPDP request that reached us: recorded and forwarded to the tenant's queue. */
  async forwardDpdp(
    me: StaffContext,
    tenantId: string,
    f: {
      kind: 'access' | 'correction' | 'erasure' | 'grievance' | 'nomination';
      subjectName: string;
      subjectContact: string | null;
      description: string;
    },
  ) {
    const t = await this.tenant(tenantId);
    const r = await this.insert(
      'dpdp_forward',
      tenantId,
      t.region,
      { staff: me },
      { dpdpKind: f.kind },
    );
    const created = await this.regions.call<{ id: string; number: string }>(
      t.region,
      'POST',
      `/internal/v1/platform/tenants/${tenantId}/privacy-requests`,
      {
        controlRequestId: r.id,
        ...f,
      },
    );
    await this.move(r.id, 'in_progress', { region_request_id: created.id }, me.staffId, {
      forwardedAs: created.number,
    });
    await this.audit.record(me, {
      action: 'data_request.dpdp_forwarded',
      target: { type: 'data_request', id: r.id },
      tenantId,
      metadata: { kind: f.kind },
    });
    return this.view(r.id);
  }

  /** Region callback: the tenant finished a forwarded DPDP request. */
  async privacyUpdated(
    tenantId: string,
    requestId: string,
    status: 'completed' | 'rejected' | 'in_progress',
  ) {
    const r = await this.load(requestId);
    if (r.tenant_id !== tenantId || r.kind !== 'dpdp_forward') throw notFound('Data request');
    if (status === 'in_progress' || !OPEN.includes(r.status)) return { ok: true };
    await this.move(r.id, status, { completed_at: this.clock.now() }, null, { by: 'tenant' });
    return { ok: true };
  }

  // ------------------------------------------------------------------ reading

  async list(f: {
    status?: 'open' | DataRequestStatus;
    kind?: DataRequestKind;
    tenantId?: string;
  }) {
    let q = this.db
      .selectFrom('platform.data_request as r')
      .leftJoin('platform.tenant_directory as t', 't.tenant_id', 'r.tenant_id')
      .select([
        'r.id',
        'r.number',
        'r.kind',
        'r.status',
        'r.tenant_id',
        't.name as tenant_name',
        'r.requester_name',
        'r.due_at',
        'r.scheduled_for',
        'r.created_at',
        'r.updated_at',
        'r.completed_at',
      ]);
    if (f.status === 'open') q = q.where('r.status', 'in', OPEN);
    else if (f.status) q = q.where('r.status', '=', f.status);
    if (f.kind) q = q.where('r.kind', '=', f.kind);
    if (f.tenantId) q = q.where('r.tenant_id', '=', f.tenantId);
    const rows = await q.orderBy('r.created_at', 'desc').limit(200).execute();
    const now = this.clock.now();
    return rows.map((r) => ({
      ...r,
      number: requestNumber(r.number),
      overdue: OPEN.includes(r.status) && r.due_at < now,
    }));
  }

  async view(id: string) {
    const r = await this.load(id);
    const [events, tenant, exportReq] = await Promise.all([
      this.db
        .selectFrom('platform.data_request_event as e')
        .leftJoin('platform.staff as s', 's.id', 'e.actor_staff_id')
        .select(['e.id', 'e.kind', 'e.data', 'e.at', 's.display_name as actor_name'])
        .where('e.request_id', '=', id)
        .orderBy('e.id')
        .execute(),
      this.db
        .selectFrom('platform.tenant_directory')
        .select(['name', 'subdomain', 'status'])
        .where('tenant_id', '=', r.tenant_id)
        .executeTakeFirst(),
      r.export_request_id ? this.load(r.export_request_id) : null,
    ]);
    return {
      id: r.id,
      number: requestNumber(r.number),
      kind: r.kind,
      status: r.status,
      tenantId: r.tenant_id,
      tenantName: tenant?.name ?? null,
      subdomain: tenant?.subdomain ?? null,
      requesterName: r.requester_name,
      requestedByStaffId: r.requested_by_staff_id,
      dueAt: r.due_at,
      overdue: OPEN.includes(r.status) && r.due_at < this.clock.now(),
      details: r.details,
      file: r.file
        ? {
            size: (r.file as DataRequestFile).size,
            sha256: (r.file as DataRequestFile).sha256,
            expiresAt: (r.file as DataRequestFile).expiresAt,
          }
        : null,
      confirmedAt: r.confirmed_at,
      approvedAt: r.approved_at,
      scheduledFor: r.scheduled_for,
      completedAt: r.completed_at,
      cancelledAt: r.cancelled_at,
      createdAt: r.created_at,
      exportRequest: exportReq
        ? { id: exportReq.id, number: requestNumber(exportReq.number), status: exportReq.status }
        : null,
      events,
    };
  }

  /** The tenant's own requests (export and deletion), for the owner's data page. */
  async forTenant(tenantId: string) {
    const rows = await this.db
      .selectFrom('platform.data_request')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('kind', 'in', ['tenant_export', 'tenant_deletion'])
      .orderBy('created_at', 'desc')
      .limit(20)
      .execute();
    return Promise.all(
      rows.map(async (r) => {
        const v = await this.view(r.id);
        return {
          id: v.id,
          number: v.number,
          kind: v.kind,
          status: v.status,
          file: v.file,
          confirmedAt: v.confirmedAt,
          scheduledFor: v.scheduledFor,
          createdAt: v.createdAt,
          completedAt: v.completedAt,
          jobId: (await this.load(r.id)).region_job_id,
        };
      }),
    );
  }

  /** Per-tenant DPDP counts from the region (no personal data). */
  async privacySummary(tenantId: string) {
    const t = await this.tenant(tenantId);
    return this.regions.call<{ open: number; overdue: number; byKind: Record<string, number> }>(
      t.region,
      'GET',
      `/internal/v1/platform/tenants/${tenantId}/privacy-summary`,
    );
  }

  private async notifyOwners(
    region: Region,
    tenantId: string,
    template: string,
    params: Record<string, string>,
  ) {
    try {
      await this.regions.call(
        region,
        'POST',
        `/internal/v1/platform/tenants/${tenantId}/notify-owners`,
        { template, params },
      );
    } catch (e) {
      this.logger.warn(`Owner notice ${template} for ${tenantId} failed: ${(e as Error).message}`);
    }
  }

  /** Clock: exports still running after an hour are checked with the region (a lost callback). */
  async reconcile(): Promise<number> {
    const stale = await this.db
      .selectFrom('platform.data_request')
      .select(['id', 'tenant_id', 'region', 'region_job_id', 'kind'])
      .where('status', '=', 'in_progress')
      .where('region_job_id', 'is not', null)
      .where('updated_at', '<', sql<Date>`${this.clock.now()}::timestamptz - interval '10 minutes'`)
      .execute();
    let n = 0;
    for (const r of stale) {
      try {
        const j = await this.regions.call<{
          status: string;
          file: DataRequestFile | null;
          error: string | null;
          result: Record<string, unknown> | null;
        }>(
          r.region,
          'GET',
          `/internal/v1/platform/tenants/${r.tenant_id}/data-jobs/${r.region_job_id}`,
        );
        if (j.status === 'succeeded' || j.status === 'failed' || j.status === 'cancelled') {
          await this.jobFinished(r.tenant_id, r.id, {
            jobId: r.region_job_id!,
            status: j.status,
            file: j.file,
            error: j.error,
            result: j.result,
          });
          n++;
        }
      } catch (e) {
        if (e instanceof AppError && e.status === 404 && r.kind === 'tenant_deletion') {
          // The tenant (and its job row's context) is gone: the purge ran.
          this.logger.warn(`Deletion job for ${r.tenant_id} not found; check the region log`);
        } else this.logger.warn(`Reconcile of ${r.id} failed: ${(e as Error).message}`);
      }
    }
    return n;
  }
}
