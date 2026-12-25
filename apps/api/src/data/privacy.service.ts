import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PrivacyRequestKind, PrivacyRequestStatus } from '@edusaas/db';
import { AuditService } from '../audit/audit.service';
import { badRequest, conflict, notFound } from '../common/errors';
import type { RequestContext } from '../common/request-context';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { MESSAGE_SENDER, type MessageSender } from '../infra/message-sender';
import { assertNotLockedOut } from '../roles/lockout';
import { owners } from '../support/people';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import { DataJobsService } from './data-jobs.service';

export const privacyNumber = (n: string | number) => `PR-${String(n).padStart(5, '0')}`;
const OPEN: PrivacyRequestStatus[] = ['received', 'in_progress'];

export interface NewPrivacyRequest {
  kind: PrivacyRequestKind;
  channel: 'self_service' | 'staff_recorded' | 'forwarded';
  subjectUserId: string | null;
  subjectName: string;
  subjectContact: string | null;
  submittedByUserId: string | null;
  description: string;
  controlRequestId?: string | null;
}

/**
 * DPDP requests (ADR 0006 §10, Q10): the tenant is the data fiduciary and answers them;
 * EduSaaS provides the tracking, the person-scoped export and the erasure tool.
 */
@Injectable()
export class PrivacyService {
  private readonly logger = new Logger('Privacy');

  constructor(
    private readonly jobs: DataJobsService,
    private readonly audit: AuditService,
    @Inject(MESSAGE_SENDER) private readonly sender: MessageSender,
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
  ) {}

  private async event(
    trx: TenantTrx,
    tenantId: string,
    requestId: string,
    kind: string,
    ctx: RequestContext | null,
    data: Record<string, unknown> = {},
  ) {
    await trx
      .insertInto('app.privacy_request_event')
      .values({
        tenant_id: tenantId,
        request_id: requestId,
        kind,
        actor_user_id: ctx?.session?.userId ?? null,
        actor_type: ctx?.session?.impersonation
          ? 'impersonation'
          : ctx?.session
            ? 'user'
            : 'system',
        data: JSON.stringify(data) as never,
        at: new Date(),
      })
      .execute();
  }

  async create(trx: TenantTrx, tenantId: string, ctx: RequestContext | null, r: NewPrivacyRequest) {
    const t = await trx
      .selectFrom('app.tenant')
      .select(['privacy_due_days', 'name'])
      .executeTakeFirstOrThrow();
    const due = new Date(Date.now() + t.privacy_due_days * 86_400_000);
    const row = await trx
      .insertInto('app.privacy_request')
      .values({
        tenant_id: tenantId,
        kind: r.kind,
        channel: r.channel,
        subject_user_id: r.subjectUserId,
        subject_name: r.subjectName,
        subject_contact: r.subjectContact,
        submitted_by_user_id: r.submittedByUserId,
        description: r.description,
        due_at: due,
        control_request_id: r.controlRequestId ?? null,
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.event(trx, tenantId, row.id, 'received', ctx, { channel: r.channel });
    await this.audit.record(
      trx,
      ctx,
      'privacy.request_received',
      { type: 'privacy_request', id: row.id },
      { kind: r.kind, channel: r.channel },
    );
    // The people who answer: the owners (privacy.requests.manage by default).
    for (const o of await owners(trx))
      if (o.email)
        await this.sender
          .send({
            channel: 'email',
            to: o.email,
            template: 'privacy_request_update',
            params: {
              number: privacyNumber(row.number),
              kind: r.kind,
              status: 'received',
              organisation: t.name,
              dueAt: due.toISOString().slice(0, 10),
            },
          })
          .catch((e: Error) => this.logger.warn(`Owner notice failed: ${e.message}`));
    return row;
  }

  async load(trx: TenantTrx, id: string) {
    const r = await trx
      .selectFrom('app.privacy_request')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!r) throw notFound('Request');
    return r;
  }

  view(r: Awaited<ReturnType<PrivacyService['load']>>, events?: unknown[]) {
    return {
      id: r.id,
      number: privacyNumber(r.number),
      kind: r.kind,
      status: r.status,
      channel: r.channel,
      subjectUserId: r.subject_user_id,
      subjectName: r.subject_name,
      subjectContact: r.subject_contact,
      description: r.description,
      response: r.response,
      outcome: r.outcome,
      dueAt: r.due_at,
      overdue: OPEN.includes(r.status) && r.due_at < new Date(),
      dataJobId: r.data_job_id,
      createdAt: r.created_at,
      completedAt: r.completed_at,
      ...(events ? { events } : {}),
    };
  }

  /** Status and a response to the requester; forwarded requests report back to EduSaaS. */
  async setStatus(
    trx: TenantTrx,
    tenantId: string,
    ctx: RequestContext,
    id: string,
    status: 'in_progress' | 'completed' | 'rejected',
    response: string | null,
  ) {
    const r = await this.load(trx, id);
    if (!OPEN.includes(r.status)) throw conflict('closed', 'This request is already closed');
    if ((status === 'completed' || status === 'rejected') && !response?.trim())
      throw badRequest('response_required', 'Write the response the requester will see');
    const done = status !== 'in_progress';
    await trx
      .updateTable('app.privacy_request')
      .set({
        status,
        response: response ?? r.response,
        completed_at: done ? new Date() : null,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.event(trx, tenantId, id, status, ctx, response ? { response } : {});
    await this.audit.record(
      trx,
      ctx,
      `privacy.request_${status}`,
      { type: 'privacy_request', id },
      { kind: r.kind },
    );
    if (r.subject_user_id && done) {
      const u = await trx
        .selectFrom('identity.user_account')
        .select('email')
        .where('id', '=', r.subject_user_id)
        .executeTakeFirst();
      if (u?.email)
        await this.sender
          .send({
            channel: 'email',
            to: u.email,
            template: 'privacy_request_update',
            params: { number: privacyNumber(r.number), kind: r.kind, status },
          })
          .catch((e: Error) => this.logger.warn(`Requester notice failed: ${e.message}`));
    }
    return { controlRequestId: r.control_request_id, status };
  }

  /** After commit: tells the control plane how a forwarded request ended. Best effort (it shows "in progress" otherwise). */
  async reportForwarded(
    tenantId: string,
    controlRequestId: string | null,
    status: 'in_progress' | 'completed' | 'rejected',
  ) {
    if (!controlRequestId) return;
    await this.controlPlane
      .support(tenantId, 'POST', `/data-requests/${controlRequestId}/privacy`, { status })
      .catch((e: Error) => this.logger.warn(`Reporting ${controlRequestId} failed: ${e.message}`));
  }

  /** Access requests: a person-scoped export (same machinery and download rules as tenant exports). */
  async startExport(trx: TenantTrx, tenantId: string, ctx: RequestContext, id: string) {
    const r = await this.load(trx, id);
    if (r.kind !== 'access')
      throw badRequest('not_access', 'Only access requests produce an export');
    if (!r.subject_user_id)
      throw badRequest('no_subject', 'This request is not linked to a member account');
    if (!OPEN.includes(r.status)) throw conflict('closed', 'This request is already closed');
    const job = await this.jobs.create(trx, tenantId, {
      kind: 'person_export',
      params: { userId: r.subject_user_id },
      requestedByUserId: ctx.session?.userId ?? null,
      privacyRequestId: r.id,
    });
    await trx
      .updateTable('app.privacy_request')
      .set({ data_job_id: job.id, status: 'in_progress', updated_at: new Date() })
      .where('id', '=', id)
      .execute();
    await this.event(trx, tenantId, id, 'export_started', ctx, { jobId: job.id });
    await this.audit.record(
      trx,
      ctx,
      'privacy.export_started',
      { type: 'privacy_request', id },
      { jobId: job.id },
    );
    return job;
  }

  /**
   * Erasure: removes the person's membership here (role assignments, guardian links and
   * delegations go with it; student records stay, unlinked) and records what was kept.
   */
  async erase(trx: TenantTrx, tenantId: string, ctx: RequestContext, id: string, kept: string) {
    const r = await this.load(trx, id);
    if (r.kind !== 'erasure') throw badRequest('not_erasure', 'Only erasure requests remove data');
    if (!r.subject_user_id)
      throw badRequest('no_subject', 'This request is not linked to a member account');
    if (!OPEN.includes(r.status)) throw conflict('closed', 'This request is already closed');
    const memberships = await trx
      .selectFrom('app.membership')
      .select('id')
      .where('user_id', '=', r.subject_user_id)
      .execute();
    const removed = memberships.length;
    if (removed) {
      await trx.deleteFrom('app.membership').where('user_id', '=', r.subject_user_id).execute();
      await assertNotLockedOut(trx);
    }
    const outcome = { erasedAt: new Date().toISOString(), membershipsRemoved: removed, kept };
    await trx
      .updateTable('app.privacy_request')
      .set({
        outcome: JSON.stringify(outcome) as never,
        status: 'in_progress',
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .execute();
    await this.event(trx, tenantId, id, 'erased', ctx, outcome);
    await this.audit.record(
      trx,
      ctx,
      'privacy.erasure_applied',
      { type: 'privacy_request', id },
      { membershipsRemoved: removed },
    );
    return outcome;
  }
}
