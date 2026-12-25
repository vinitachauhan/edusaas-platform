import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { sql } from 'kysely';
import { AppError, conflict, forbidden, notFound } from '@edusaas/http';
import {
  identifierHmac,
  type ImpersonationSigner,
  InvalidIdentifierError,
  maskIdentifier,
  normalizeIdentifier,
} from '@edusaas/identity';
import { PlatformAudit } from '../audit/platform-audit.service';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { type Region, RegionClient } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb, IMPERSONATION_SIGNER } from '../infra/tokens';

/** An approval must be used within this long. */
export const APPROVAL_VALID_MS = 60 * 60_000;
const CALLING_CODES: Record<string, string> = { IN: '91', US: '1' };

export interface ImpersonationRequest {
  tenantId: string;
  identifier: string;
  ticketRef: string;
  reason: string;
  durationMinutes: number;
}

/**
 * Impersonation (ADR 0004): request → approval by someone else → start (a signed,
 * one-use assertion the tenant web app exchanges at the region) → end, by the
 * staff member, an approver, the time limit, or signing out in the tenant app.
 */
@Injectable()
export class ImpersonationService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('Impersonation');
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(CONTROL_ENV) private readonly env: ControlEnv,
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(IMPERSONATION_SIGNER) private readonly signer: ImpersonationSigner,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  onApplicationBootstrap() {
    if (this.env.SWEEP_INTERVAL_SECONDS > 0) {
      this.timer = setInterval(
        () => void this.sweep().catch((e) => this.logger.error(e)),
        this.env.SWEEP_INTERVAL_SECONDS * 1000,
      );
      this.timer.unref();
    }
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  async request(me: StaffContext, r: ImpersonationRequest) {
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select(['tenant_id', 'region', 'country', 'status'])
      .where('tenant_id', '=', r.tenantId)
      .executeTakeFirst();
    if (!t || t.status === 'deleted') throw notFound('Organisation');
    let id;
    try {
      id = normalizeIdentifier(r.identifier, t.country ? CALLING_CODES[t.country] : undefined);
    } catch (e) {
      if (e instanceof InvalidIdentifierError)
        throw new AppError(400, 'invalid_identifier', e.message);
      throw e;
    }
    const person = await this.db
      .selectFrom('platform.person_identifier as i')
      .innerJoin('platform.person_region as r', 'r.person_id', 'i.person_id')
      .select('i.person_id')
      .where('i.identifier_hmac', '=', identifierHmac(this.env.IDENTIFIER_PEPPER, id))
      .where('r.region', '=', t.region)
      .executeTakeFirst();
    // Membership of this tenant is checked by the region when the session starts.
    if (!person)
      throw new AppError(
        404,
        'user_not_found',
        'No user with that email or phone in this organisation’s region',
      );
    const row = await this.db
      .insertInto('platform.impersonation')
      .values({
        requested_by: me.staffId,
        tenant_id: t.tenant_id,
        region: t.region,
        target_person_id: person.person_id,
        target_identifier_masked: maskIdentifier(id),
        ticket_ref: r.ticketRef,
        reason: r.reason,
        duration_minutes: r.durationMinutes,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(me, {
      action: 'impersonation.requested',
      target: { type: 'impersonation', id: row.id },
      tenantId: t.tenant_id,
      metadata: {
        ticketRef: r.ticketRef,
        reason: r.reason,
        durationMinutes: r.durationMinutes,
        user: maskIdentifier(id),
      },
    });
    return { id: row.id };
  }

  async list(me: StaffContext, status?: string) {
    const canSeeAll = me.permissions.has('platform.impersonation.approve');
    const rows = await this.db
      .selectFrom('platform.impersonation as i')
      .innerJoin('platform.staff as rq', 'rq.id', 'i.requested_by')
      .leftJoin('platform.staff as dc', 'dc.id', 'i.decided_by')
      .leftJoin('platform.tenant_directory as t', 't.tenant_id', 'i.tenant_id')
      .select([
        'i.id',
        'i.tenant_id',
        't.name as tenant_name',
        'i.region',
        'i.target_identifier_masked',
        'i.ticket_ref',
        'i.reason',
        'i.duration_minutes',
        'i.status',
        'i.requested_by',
        'rq.display_name as requested_by_name',
        'dc.display_name as decided_by_name',
        'i.decided_at',
        'i.decision_note',
        'i.started_at',
        'i.ends_at',
        'i.ended_at',
        'i.end_reason',
        'i.created_at',
      ])
      .$if(!canSeeAll, (q) => q.where('i.requested_by', '=', me.staffId))
      .$if(!!status, (q) => q.where('i.status', '=', status as never))
      .orderBy('i.created_at', 'desc')
      .limit(200)
      .execute();
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      tenantName: r.tenant_name,
      region: r.region,
      user: r.target_identifier_masked,
      ticketRef: r.ticket_ref,
      reason: r.reason,
      durationMinutes: r.duration_minutes,
      status: r.status,
      mine: r.requested_by === me.staffId,
      requestedBy: r.requested_by_name,
      decidedBy: r.decided_by_name,
      decidedAt: r.decided_at,
      decisionNote: r.decision_note,
      startedAt: r.started_at,
      endsAt: r.ends_at,
      endedAt: r.ended_at,
      endReason: r.end_reason,
      createdAt: r.created_at,
    }));
  }

  async decide(me: StaffContext, id: string, approve: boolean, note: string | null) {
    const i = await this.get(id);
    if (i.requested_by === me.staffId) throw forbidden('Someone else must approve your request');
    if (i.status !== 'pending')
      throw conflict('not_pending', 'This request has already been decided');
    await this.db
      .updateTable('platform.impersonation')
      .set({
        status: approve ? 'approved' : 'rejected',
        decided_by: me.staffId,
        decided_at: new Date(),
        decision_note: note,
      })
      .where('id', '=', i.id)
      .where('status', '=', 'pending')
      .execute();
    await this.audit.record(me, {
      action: approve ? 'impersonation.approved' : 'impersonation.rejected',
      target: { type: 'impersonation', id: i.id },
      tenantId: i.tenant_id,
      metadata: { note },
    });
    return { status: approve ? 'approved' : 'rejected' };
  }

  async cancel(me: StaffContext, id: string) {
    const i = await this.get(id);
    if (i.requested_by !== me.staffId) throw forbidden();
    if (i.status !== 'pending' && i.status !== 'approved')
      throw conflict('not_cancellable', 'This request can no longer be cancelled');
    await this.db
      .updateTable('platform.impersonation')
      .set({ status: 'cancelled' })
      .where('id', '=', i.id)
      .execute();
    await this.audit.record(me, {
      action: 'impersonation.cancelled',
      target: { type: 'impersonation', id: i.id },
      tenantId: i.tenant_id,
    });
    return { status: 'cancelled' };
  }

  /** The requester starts an approved request: returns a one-use link into the tenant app. */
  async start(me: StaffContext, id: string) {
    const i = await this.get(id);
    if (i.requested_by !== me.staffId)
      throw forbidden('Only the person who asked can start this session');
    if (i.status !== 'approved') throw conflict('not_approved', 'This request is not approved');
    if (!i.decided_at || Date.now() - i.decided_at.getTime() > APPROVAL_VALID_MS) {
      await this.db
        .updateTable('platform.impersonation')
        .set({ status: 'expired', end_reason: 'approval_expired' })
        .where('id', '=', i.id)
        .execute();
      throw conflict('approval_expired', 'The approval has expired. Ask again.');
    }
    const startedAt = new Date();
    // Whole seconds: the assertion carries the end as a JWT NumericDate, so both sides agree exactly.
    const endsAt = new Date(
      Math.floor((startedAt.getTime() + i.duration_minutes * 60_000) / 1000) * 1000,
    );
    const updated = await this.db
      .updateTable('platform.impersonation')
      .set({ status: 'active', started_at: startedAt, ends_at: endsAt })
      .where('id', '=', i.id)
      .where('status', '=', 'approved')
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) === 0)
      throw conflict('not_approved', 'This request is not approved');
    const assertion = await this.signer.sign(i.region, {
      impersonationId: i.id,
      personId: i.target_person_id,
      tenantId: i.tenant_id,
      staffId: me.staffId,
      staffName: me.displayName,
      ticketRef: i.ticket_ref,
      reason: i.reason,
      endsAt,
    });
    await this.audit.record(me, {
      action: 'impersonation.started',
      target: { type: 'impersonation', id: i.id },
      tenantId: i.tenant_id,
      metadata: { endsAt: endsAt.toISOString() },
    });
    const fragment = new URLSearchParams({
      assertion,
      region: i.region,
      api: this.regions.publicUrl(i.region as Region) ?? '',
    });
    return {
      endsAt,
      url: `${new URL('/impersonate', this.env.WEB_APP_URL).toString()}#${fragment.toString()}`,
    };
  }

  /** Ends an active session: the requester, or anyone who can approve. */
  async end(me: StaffContext, id: string) {
    const i = await this.get(id);
    if (i.requested_by !== me.staffId && !me.permissions.has('platform.impersonation.approve'))
      throw forbidden();
    if (i.status !== 'active') throw conflict('not_active', 'This session is not active');
    await this.close(
      i.id,
      'ended',
      i.requested_by === me.staffId ? 'ended_by_staff' : 'ended_by_approver',
      me,
    );
    return { status: 'ended' };
  }

  /** Called by the region when the staff member signs out of the tenant app. */
  async endedInRegion(id: string, reason: string) {
    await this.db
      .updateTable('platform.impersonation')
      .set({ status: 'ended', ended_at: new Date(), end_reason: reason })
      .where('id', '=', id)
      .where('status', '=', 'active')
      .execute();
  }

  /** Closes sessions past their time limit and approvals nobody used. */
  async sweep(): Promise<number> {
    const due = await this.db
      .selectFrom('platform.impersonation')
      .select('id')
      .where('status', '=', 'active')
      .where('ends_at', '<=', new Date())
      .execute();
    for (const d of due) await this.close(d.id, 'expired', 'time_limit', null);
    await sql`update platform.impersonation set status = 'expired', end_reason = 'approval_expired'
              where status = 'approved' and decided_at < now() - make_interval(secs => ${APPROVAL_VALID_MS / 1000})`.execute(
      this.db,
    );
    return due.length;
  }

  private async close(
    id: string,
    status: 'ended' | 'expired',
    reason: string,
    by: StaffContext | null,
  ) {
    const i = await this.get(id);
    try {
      await this.regions.call(
        i.region as Region,
        'POST',
        `/internal/v1/platform/impersonations/${i.id}/end`,
        { endedBy: by?.displayName ?? 'Time limit', reason },
      );
    } catch (e) {
      // The region session has a hard expiry of its own; record the failure and carry on.
      this.logger.warn(
        `Region did not confirm the end of impersonation ${i.id}: ${(e as Error).message}`,
      );
    }
    const r = await this.db
      .updateTable('platform.impersonation')
      .set({ status, ended_at: new Date(), ended_by: by?.staffId ?? null, end_reason: reason })
      .where('id', '=', i.id)
      .where('status', '=', 'active')
      .executeTakeFirst();
    if (Number(r.numUpdatedRows) > 0)
      await this.audit.record(by, {
        action: status === 'expired' ? 'impersonation.expired' : 'impersonation.ended',
        target: { type: 'impersonation', id: i.id },
        tenantId: i.tenant_id,
        metadata: { reason },
      });
  }

  private async get(id: string) {
    const i = await this.db
      .selectFrom('platform.impersonation')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!i) throw notFound('Impersonation request');
    return i;
  }
}
