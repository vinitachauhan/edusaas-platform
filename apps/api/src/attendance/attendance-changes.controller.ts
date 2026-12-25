import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { ATTENDANCE_STATUSES } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { hhmm, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import { PeopleService } from '../people/people.service';
import { TenantDb } from '../tenancy/tenant-db.service';
import { AttendanceService, EDIT_AFTER_LOCK, MARK, NO_STUDENT, VIEW } from './attendance.service';

const status = z.enum(ATTENDANCE_STATUSES);

/**
 * Changes to locked registers (ADR 0008 §6) and attendance settings (§10). A
 * request waits for someone with attendance.edit_after_lock over the register;
 * approving applies it and audits `attendance.changed_after_lock` with old and new values.
 */
@Controller('v1')
export class AttendanceChangesController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly attendance: AttendanceService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Requests the caller may decide, plus their own. */
  @Get('attendance/changes')
  @RequirePermission(MARK)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({ status: z.enum(['pending', 'approved', 'rejected']).default('pending') }),
      q,
    );
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const rows = await trx
        .selectFrom('app.attendance_change as c')
        .innerJoin('app.attendance_session as s', 's.id', 'c.session_id')
        .leftJoin('app.subject as sub', 'sub.id', 's.subject_id')
        .leftJoin('app.period as p', 'p.id', 's.period_id')
        .select([
          'c.id',
          'c.session_id',
          'c.requested_by_user_id',
          'c.reason',
          'c.changes',
          'c.status',
          'c.decided_at',
          'c.decision_note',
          'c.created_at',
          's.kind',
          's.group_id',
          's.on_date',
          's.subject_id',
          'sub.name as subject_name',
          'p.name as period_name',
        ])
        .where('c.status', '=', f.status)
        .orderBy('c.created_at', 'desc')
        .limit(500)
        .execute();
      const visible = rows
        .map((r) => {
          const target = {
            ...tree.target(r.group_id),
            subjectId: r.subject_id,
            studentId: NO_STUDENT,
          };
          return { r, canDecide: this.authz.can(ctx, EDIT_AFTER_LOCK, target) };
        })
        .filter((x) => x.canDecide || x.r.requested_by_user_id === userId);
      const studentIds = [...new Set(visible.flatMap((x) => x.r.changes.map((c) => c.studentId)))];
      const names = new Map(
        (studentIds.length
          ? await trx
              .selectFrom('app.student')
              .select(['id', 'full_name'])
              .where('id', 'in', studentIds)
              .execute()
          : []
        ).map((s) => [s.id, s.full_name]),
      );
      const current = new Map<string, string>();
      if (visible.length) {
        const recs = await trx
          .selectFrom('app.attendance_record')
          .select(['session_id', 'student_id', 'status'])
          .where(
            'session_id',
            'in',
            visible.map((x) => x.r.session_id),
          )
          .execute();
        for (const r of recs) current.set(`${r.session_id}:${r.student_id}`, r.status);
      }
      return {
        changes: visible.map(({ r, canDecide }) => ({
          id: r.id,
          sessionId: r.session_id,
          kind: r.kind,
          date: r.on_date,
          groupId: r.group_id,
          groupName: tree.displayName(r.group_id),
          subjectName: r.subject_name,
          periodName: r.period_name,
          reason: r.reason,
          status: r.status,
          mine: r.requested_by_user_id === userId,
          canDecide: canDecide && r.status === 'pending',
          decidedAt: r.decided_at,
          decisionNote: r.decision_note,
          createdAt: r.created_at,
          items: r.changes.map((c) => ({
            studentId: c.studentId,
            studentName: names.get(c.studentId) ?? null,
            from: current.get(`${r.session_id}:${c.studentId}`) ?? null,
            to: c.status,
            note: c.note ?? null,
          })),
        })),
      };
    });
  }

  /** An explicit request to change a locked register. */
  @Post('attendance/changes')
  @RequirePermission(MARK)
  async request(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        sessionId: uuid,
        reason: text(500),
        changes: z
          .array(z.object({ studentId: uuid, status, note: optText(300).optional() }))
          .min(1)
          .max(1000),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const { session } = await this.attendance.sessionById(ctx, trx, tree, b.sessionId, 'mark');
      if (Date.now() < session.locks_at.getTime())
        throw badRequest('not_locked', 'This register is still open: save it directly');
      const known = await this.attendance.records(trx, session.id);
      const roster = new Set(
        (await this.attendance.roster(trx, session.group_id)).map((s) => s.id),
      );
      const outside = b.changes.filter((c) => !known.has(c.studentId) && !roster.has(c.studentId));
      if (outside.length)
        throw badRequest('not_in_register', 'Some students are not in this register');
      const row = await trx
        .insertInto('app.attendance_change')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          session_id: session.id,
          requested_by_user_id: requireSession(ctx).userId,
          reason: b.reason,
          changes: JSON.stringify(
            b.changes.map((c) => ({
              studentId: c.studentId,
              status: c.status,
              note: c.note ?? null,
            })),
          ),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'attendance.change_requested',
        { type: 'attendance_session', id: session.id },
        { changeId: row.id, count: b.changes.length },
      );
      return { id: row.id, status: 'pending' };
    });
  }

  @Post('attendance/changes/:changeId/approve')
  @RequirePermission(EDIT_AFTER_LOCK)
  async approve(
    @Param('changeId') changeId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    return this.decide(ctx, changeId, body, 'approved');
  }

  @Post('attendance/changes/:changeId/reject')
  @RequirePermission(EDIT_AFTER_LOCK)
  async reject(
    @Param('changeId') changeId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    return this.decide(ctx, changeId, body, 'rejected');
  }

  private async decide(
    ctx: RequestContext,
    changeId: string,
    body: unknown,
    decision: 'approved' | 'rejected',
  ) {
    const id = parse(uuid, changeId);
    const b = parse(z.object({ note: optText(500) }), body ?? {});
    const out = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const change = await trx
        .selectFrom('app.attendance_change')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!change) throw notFound('Change request');
      const { session, reg } = await this.attendance.sessionById(
        ctx,
        trx,
        tree,
        change.session_id,
        'view',
      );
      if (!this.authz.can(ctx, EDIT_AFTER_LOCK, reg.target)) throw forbidden();
      if (change.status !== 'pending')
        throw conflict('already_decided', 'This request has already been decided');
      await trx
        .updateTable('app.attendance_change')
        .set({
          status: decision,
          decided_by_user_id: requireSession(ctx).userId,
          decided_at: new Date(),
          decision_note: b.note,
        })
        .where('id', '=', id)
        .execute();
      if (decision === 'rejected') {
        await this.audit.record(
          trx,
          ctx,
          'attendance.change_rejected',
          { type: 'attendance_session', id: session.id },
          { changeId: id },
        );
        return { alerts: 0, version: session.version };
      }
      const locked = await trx
        .selectFrom('app.attendance_session')
        .select(['id', 'version', 'locks_at', 'kind', 'on_date'])
        .where('id', '=', session.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const server = await this.attendance.records(trx, session.id);
      const items = change.changes
        .map((c) => ({ studentId: c.studentId, status: c.status, note: c.note ?? null }))
        .filter((c) => {
          const s = server.get(c.studentId);
          return !s || s.status !== c.status || (s.note ?? null) !== c.note;
        });
      let result = { alerts: 0, version: locked.version };
      if (items.length)
        result = await this.attendance.apply(
          ctx,
          trx,
          reg,
          locked,
          server,
          items,
          'approved_change',
        );
      await this.attendance.auditLockedChange(
        trx,
        ctx,
        session.id,
        id,
        change.reason,
        server,
        items,
      );
      return result;
    });
    if (out.alerts) this.notifications.kick(requireTenant(ctx).tenantId);
    return { id, status: decision, version: out.version };
  }

  // ---------------------------------------------------------------- settings

  @Get('attendance/settings')
  @RequirePermission(VIEW)
  async settings(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, (trx) => this.attendance.settings(trx));
  }

  @Patch('attendance/settings')
  @RequirePermission('tenant.settings.manage')
  async updateSettings(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    this.authz.authorize(ctx, 'tenant.settings.manage', {});
    const b = parse(
      z.object({
        dailyLockTime: hhmm.optional(),
        periodLockMinutes: z.number().int().min(0).max(10080).optional(),
        alertStatuses: z
          .array(z.enum(['absent', 'late', 'half_day']))
          .max(3)
          .optional(),
        alertPeriodAbsence: z.boolean().optional(),
        alertChannels: z
          .array(z.enum(['in_app', 'sms', 'email']))
          .max(3)
          .optional(),
      }),
      body,
    );
    return this.db.run(ctx, async (trx) => {
      const cur = await this.attendance.settings(trx);
      const next = {
        dailyLockTime: (b.dailyLockTime ?? cur.dailyLockTime).slice(0, 5),
        periodLockMinutes: b.periodLockMinutes ?? cur.periodLockMinutes,
        alertStatuses: b.alertStatuses ? [...new Set(b.alertStatuses)] : cur.alertStatuses,
        alertPeriodAbsence: b.alertPeriodAbsence ?? cur.alertPeriodAbsence,
        alertChannels: b.alertChannels ? [...new Set(b.alertChannels)] : cur.alertChannels,
      };
      const values = {
        daily_lock_time: next.dailyLockTime,
        period_lock_minutes: next.periodLockMinutes,
        alert_statuses: next.alertStatuses,
        alert_period_absence: next.alertPeriodAbsence,
        alert_channels: next.alertChannels,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.attendance_setting')
        .values({ tenant_id: requireTenant(ctx).tenantId, ...values })
        .onConflict((oc) => oc.column('tenant_id').doUpdateSet(values))
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'attendance.settings_changed',
        { type: 'tenant', id: requireTenant(ctx).tenantId },
        { changed: Object.keys(b) },
      );
      return next;
    });
  }
}
