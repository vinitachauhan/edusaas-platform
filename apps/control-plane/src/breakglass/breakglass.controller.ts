import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { AppError, conflict, forbidden, notFound, parse, uuid } from '@edusaas/http';
import { PlatformAudit } from '../audit/platform-audit.service';
import { RequirePlatform, Staff } from '../infra/decorators';
import { type Region, RegionClient } from '../infra/region.client';
import type { StaffContext } from '../infra/staff.guard';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';

/**
 * Break-glass (ADR 0004): time-boxed access to one tenant's personal data,
 * approved by someone else with breakglass.approve (Super Admin or SRE lead),
 * expiring on its own. No platform role reads tenant personal data without it.
 */
@Controller('v1')
export class BreakGlassController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly regions: RegionClient,
    private readonly audit: PlatformAudit,
  ) {}

  @RequirePlatform('platform.breakglass.request', 'platform.breakglass.approve')
  @Get('breakglass')
  async list(@Staff() me: StaffContext, @Query('status') status?: string) {
    const s = parse(
      z.enum(['pending', 'approved', 'rejected', 'cancelled', 'revoked']).optional(),
      status,
    );
    const all = me.permissions.has('platform.breakglass.approve');
    const rows = await this.db
      .selectFrom('platform.break_glass as b')
      .innerJoin('platform.staff as rq', 'rq.id', 'b.requested_by')
      .leftJoin('platform.staff as dc', 'dc.id', 'b.decided_by')
      .leftJoin('platform.tenant_directory as t', 't.tenant_id', 'b.tenant_id')
      .select([
        'b.id',
        'b.tenant_id',
        't.name as tenant_name',
        'b.ticket_ref',
        'b.reason',
        'b.duration_minutes',
        'b.status',
        'b.requested_by',
        'rq.display_name as requested_by_name',
        'dc.display_name as decided_by_name',
        'b.decided_at',
        'b.decision_note',
        'b.expires_at',
        'b.revoked_at',
        'b.created_at',
      ])
      .$if(!all, (q) => q.where('b.requested_by', '=', me.staffId))
      .$if(!!s, (q) => q.where('b.status', '=', s!))
      .orderBy('b.created_at', 'desc')
      .limit(200)
      .execute();
    const now = Date.now();
    return rows.map((r) => ({
      id: r.id,
      tenantId: r.tenant_id,
      tenantName: r.tenant_name,
      ticketRef: r.ticket_ref,
      reason: r.reason,
      durationMinutes: r.duration_minutes,
      status: r.status,
      active: r.status === 'approved' && !!r.expires_at && r.expires_at.getTime() > now,
      mine: r.requested_by === me.staffId,
      requestedBy: r.requested_by_name,
      decidedBy: r.decided_by_name,
      decidedAt: r.decided_at,
      decisionNote: r.decision_note,
      expiresAt: r.expires_at,
      revokedAt: r.revoked_at,
      createdAt: r.created_at,
    }));
  }

  @RequirePlatform('platform.breakglass.request')
  @Post('breakglass')
  async request(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        tenantId: uuid,
        ticketRef: z.string().trim().min(1).max(100),
        reason: z.string().trim().min(10).max(1000),
        durationMinutes: z.number().int().min(15).max(240).default(60),
      }),
      body,
    );
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select('tenant_id')
      .where('tenant_id', '=', b.tenantId)
      .executeTakeFirst();
    if (!t) throw notFound('Organisation');
    const r = await this.db
      .insertInto('platform.break_glass')
      .values({
        requested_by: me.staffId,
        tenant_id: b.tenantId,
        ticket_ref: b.ticketRef,
        reason: b.reason,
        duration_minutes: b.durationMinutes,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.audit.record(me, {
      action: 'breakglass.requested',
      target: { type: 'break_glass', id: r.id },
      tenantId: b.tenantId,
      metadata: { ticketRef: b.ticketRef, reason: b.reason, durationMinutes: b.durationMinutes },
    });
    return { id: r.id };
  }

  @RequirePlatform('platform.breakglass.approve')
  @Post('breakglass/:id/approve')
  @HttpCode(200)
  approve(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.decide(me, id, true, body);
  }

  @RequirePlatform('platform.breakglass.approve')
  @Post('breakglass/:id/reject')
  @HttpCode(200)
  reject(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.decide(me, id, false, body);
  }

  private async decide(me: StaffContext, id: string, approve: boolean, body: unknown) {
    const { note } = parse(z.object({ note: z.string().trim().max(1000).optional() }), body ?? {});
    const g = await this.get(id);
    if (g.requested_by === me.staffId) throw forbidden('Someone else must approve your request');
    if (g.status !== 'pending')
      throw conflict('not_pending', 'This request has already been decided');
    const now = new Date();
    await this.db
      .updateTable('platform.break_glass')
      .set({
        status: approve ? 'approved' : 'rejected',
        decided_by: me.staffId,
        decided_at: now,
        decision_note: note ?? null,
        expires_at: approve ? new Date(now.getTime() + g.duration_minutes * 60_000) : null,
      })
      .where('id', '=', g.id)
      .where('status', '=', 'pending')
      .execute();
    await this.audit.record(me, {
      action: approve ? 'breakglass.approved' : 'breakglass.rejected',
      target: { type: 'break_glass', id: g.id },
      tenantId: g.tenant_id,
      metadata: { note },
    });
    return { status: approve ? 'approved' : 'rejected' };
  }

  /** The requester cancels a pending request or gives up a grant; an approver can revoke any grant. */
  @RequirePlatform('platform.breakglass.request', 'platform.breakglass.approve')
  @Post('breakglass/:id/revoke')
  @HttpCode(200)
  async revoke(@Staff() me: StaffContext, @Param('id') id: string) {
    const g = await this.get(id);
    const mine = g.requested_by === me.staffId;
    if (!mine && !me.permissions.has('platform.breakglass.approve')) throw forbidden();
    if (g.status === 'pending' && mine) {
      await this.db
        .updateTable('platform.break_glass')
        .set({ status: 'cancelled' })
        .where('id', '=', g.id)
        .execute();
      await this.audit.record(me, {
        action: 'breakglass.cancelled',
        target: { type: 'break_glass', id: g.id },
        tenantId: g.tenant_id,
      });
      return { status: 'cancelled' };
    }
    if (g.status !== 'approved') throw conflict('not_active', 'This grant is not active');
    await this.db
      .updateTable('platform.break_glass')
      .set({ status: 'revoked', revoked_at: new Date(), revoked_by: me.staffId })
      .where('id', '=', g.id)
      .execute();
    await this.audit.record(me, {
      action: 'breakglass.revoked',
      target: { type: 'break_glass', id: g.id },
      tenantId: g.tenant_id,
    });
    return { status: 'revoked' };
  }

  /** Tenant personal data: only with the caller's own active grant for this tenant; every view is logged. */
  @Get('tenants/:tenantId/members')
  async members(@Staff() me: StaffContext, @Param('tenantId') tenantId: string) {
    const tid = parse(uuid, tenantId);
    const grant = await this.db
      .selectFrom('platform.break_glass')
      .select(['id', 'expires_at'])
      .where('tenant_id', '=', tid)
      .where('requested_by', '=', me.staffId)
      .where('status', '=', 'approved')
      .where('expires_at', '>', new Date())
      .orderBy('expires_at', 'desc')
      .executeTakeFirst();
    if (!grant)
      throw new AppError(
        403,
        'breakglass_required',
        'Personal data needs an approved break-glass grant for this organisation',
      );
    const t = await this.db
      .selectFrom('platform.tenant_directory')
      .select('region')
      .where('tenant_id', '=', tid)
      .executeTakeFirstOrThrow();
    const members = await this.regions.call<unknown[]>(
      t.region as Region,
      'GET',
      `/internal/v1/platform/tenants/${tid}/members`,
    );
    await this.audit.record(me, {
      action: 'tenant.pii_viewed',
      target: { type: 'tenant', id: tid },
      tenantId: tid,
      metadata: { breakGlassId: grant.id, view: 'members', count: members.length },
    });
    return { breakGlassId: grant.id, expiresAt: grant.expires_at, members };
  }

  private async get(id: string) {
    const g = await this.db
      .selectFrom('platform.break_glass')
      .selectAll()
      .where('id', '=', parse(uuid, id))
      .executeTakeFirst();
    if (!g) throw notFound('Break-glass request');
    return g;
  }
}
