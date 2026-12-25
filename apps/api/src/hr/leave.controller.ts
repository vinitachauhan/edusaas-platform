import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { isoWeekday } from '@edusaas/domain';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText, text } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { NotificationsService } from '../notifications/notifications.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { HR, HrService, n, type StaffRow } from './hr.service';

const SUBSTITUTIONS = 'substitutions.manage';
const MAX_SPAN_DAYS = 366;

const typeBody = z
  .object({
    code: z
      .string()
      .trim()
      .regex(/^[A-Z][A-Z0-9_]{0,11}$/, 'Use 1-12 capitals, digits or _'),
    name: text(80),
    paid: z.boolean(),
    annualDays: z.number().min(0).max(366).multipleOf(0.5),
    carryForwardMax: z.number().min(0).max(366).multipleOf(0.5),
    allowHalfDay: z.boolean().default(true),
    active: z.boolean().default(true),
  })
  .refine((t) => t.paid || (t.annualDays === 0 && t.carryForwardMax === 0), {
    message: 'Unpaid leave has no annual grant or carry-forward',
    path: ['annualDays'],
  });

type RequestRow = {
  id: string;
  staff_id: string;
  leave_type_id: string;
  starts_on: string;
  ends_on: string;
  half_day: boolean;
  days: string;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  requested_by_user_id: string;
  decided_by_user_id: string | null;
  decision_note: string | null;
  created_at: Date;
};

/**
 * Leave (ADR 0013 §2): types, lazily created yearly balances, requests by the staff
 * member and decisions by someone else. Approval locks the balance row, writes the
 * on-leave days into staff attendance and tells whoever arranges cover.
 */
@Controller('v1/hr/leave')
export class LeaveController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly hr: HrService,
    private readonly notifications: NotificationsService,
  ) {}

  // ---------------------------------------------------------------- types

  @Post('types')
  @RequirePermission(HR.MANAGE)
  async createType(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(typeBody, body);
    this.tenantWide(ctx);
    return this.db.run(ctx, async (trx) => {
      const row = await trx
        .insertInto('app.leave_type')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          code: b.code,
          name: b.name,
          paid: b.paid,
          annual_days: b.annualDays,
          carry_forward_max: b.carryForwardMax,
          allow_half_day: b.allowHalfDay,
          active: b.active,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23505')
            throw conflict('leave_type_exists', 'A leave type with this code already exists');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'hr.leave_type_created',
        { type: 'leave_type', id: row.id },
        b,
      );
      return { id: row.id };
    });
  }

  /** The code and paid flag are fixed once created: balances and payroll depend on them. */
  @Put('types/:typeId')
  @RequirePermission(HR.MANAGE)
  async updateType(
    @Param('typeId') typeId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, typeId);
    const b = parse(typeBody, body);
    this.tenantWide(ctx);
    return this.db.run(ctx, async (trx) => {
      const t = await trx
        .selectFrom('app.leave_type')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!t) throw notFound('Leave type');
      if (t.code !== b.code || t.paid !== b.paid)
        throw badRequest('type_fixed', 'The code and paid flag of a leave type cannot change');
      await trx
        .updateTable('app.leave_type')
        .set({
          name: b.name,
          annual_days: b.annualDays,
          carry_forward_max: b.carryForwardMax,
          allow_half_day: b.allowHalfDay,
          active: b.active,
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'hr.leave_type_updated', { type: 'leave_type', id }, b);
      return { id };
    });
  }

  // ---------------------------------------------------------------- requests

  /** A staff member asks for leave for themselves. */
  @Post('requests')
  @RequirePermission(HR.REQUEST)
  async request(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(
      z.object({
        leaveTypeId: uuid,
        startsOn: isoDate,
        endsOn: isoDate,
        halfDay: z.boolean().default(false),
        reason: optText(500),
      }),
      body,
    );
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const me = await this.hr.me(ctx, trx);
      this.authz.authorize(ctx, HR.REQUEST, this.hr.target(me));
      if (me.status !== 'active') throw badRequest('staff_left', 'This staff record is closed');
      if (b.endsOn < b.startsOn)
        throw badRequest('bad_range', 'The leave must end on or after its start');
      if (spanDays(b.startsOn, b.endsOn) > MAX_SPAN_DAYS)
        throw badRequest('too_long', 'Ask for at most a year at a time');
      const type = await trx
        .selectFrom('app.leave_type')
        .selectAll()
        .where('id', '=', b.leaveTypeId)
        .where('active', '=', true)
        .executeTakeFirst();
      if (!type) throw notFound('Leave type');
      if (b.halfDay && (b.startsOn !== b.endsOn || !type.allow_half_day))
        throw badRequest('half_day', 'A half day is a single day of a type that allows it');
      const settings = await this.hr.settings(trx, tenant);
      const yearStart = this.hr.yearStart(b.startsOn, settings);
      if (this.hr.yearStart(b.endsOn, settings) !== yearStart)
        throw badRequest('spans_leave_years', 'Split leave that crosses into the next leave year');
      const dates = await this.hr.workingDates(trx, me.branch_id, b.startsOn, b.endsOn);
      if (!dates.length) throw badRequest('no_working_days', 'These dates have no working days');
      const days = b.halfDay ? 0.5 : dates.length;
      // Serialises this person's requests, so two at once cannot both pass the checks.
      await trx.selectFrom('app.staff').select('id').where('id', '=', me.id).forUpdate().execute();
      await this.noOverlap(trx, me.id, b.startsOn, b.endsOn, null);
      if (type.paid) {
        const bal = await this.hr.balance(trx, tenant.tenantId, me.id, type, yearStart);
        const pending = await this.pendingDays(trx, me.id, type.id, yearStart, null);
        const available = n(bal.granted) + n(bal.carried) + n(bal.adjusted) - n(bal.used) - pending;
        if (days > available)
          throw new AppError(
            409,
            'insufficient_balance',
            `Only ${available} days of ${type.name} are available`,
            {
              available,
            },
          );
      }
      const row = await trx
        .insertInto('app.leave_request')
        .values({
          tenant_id: tenant.tenantId,
          staff_id: me.id,
          leave_type_id: type.id,
          starts_on: b.startsOn,
          ends_on: b.endsOn,
          half_day: b.halfDay,
          days,
          reason: b.reason || null,
          requested_by_user_id: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const approvers = (await this.hr.holdersFor(trx, HR.APPROVE, me)).filter(
        (m) => m !== me.membership_id,
      );
      await this.notifications.queueForMembers(
        trx,
        tenant.tenantId,
        approvers.map((membershipId) => ({
          membershipId,
          kind: 'leave_requested' as const,
          params: {
            organisation: tenant.name,
            staff: me.full_name,
            type: type.name,
            from: b.startsOn,
            to: b.endsOn,
            days: String(days),
          },
          dedupeKey: `leave_requested:${row.id}`,
          channels: ['in_app', 'push'] as const,
          link: '/hr/leave',
        })),
      );
      await this.audit.record(
        trx,
        ctx,
        'hr.leave_requested',
        { type: 'leave_request', id: row.id },
        { leaveTypeId: type.id, startsOn: b.startsOn, endsOn: b.endsOn, days },
      );
      return { id: row.id, days };
    });
  }

  /** Requests the caller may decide (pending by default), for staff in their scope. */
  @Get('requests')
  @RequirePermission(HR.APPROVE)
  async list(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(
      z.object({
        status: z.enum(['pending', 'approved', 'rejected', 'cancelled']).default('pending'),
        from: isoDate.optional(),
      }),
      q,
    );
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      let query = trx
        .selectFrom('app.leave_request as r')
        .innerJoin('app.leave_type as t', 't.id', 'r.leave_type_id')
        .innerJoin('app.staff as st', 'st.id', 'r.staff_id')
        .leftJoin('app.membership as m', 'm.id', 'st.membership_id')
        .select([
          'r.id',
          'r.staff_id',
          'r.starts_on',
          'r.ends_on',
          'r.half_day',
          'r.days',
          'r.reason',
          'r.status',
          'r.requested_by_user_id',
          'r.decision_note',
          'r.created_at',
          't.name as type',
          't.paid',
          'st.full_name',
          'st.branch_id',
          'st.department_id',
          'm.user_id',
        ])
        .where('r.status', '=', f.status);
      if (f.from) query = query.where('r.ends_on', '>=', f.from);
      const rows = await query.orderBy('r.starts_on').limit(500).execute();
      return {
        requests: rows
          .filter((r) => this.authz.can(ctx, HR.APPROVE, this.hr.target(r)))
          .map((r) => ({
            id: r.id,
            staffId: r.staff_id,
            name: r.full_name,
            type: r.type,
            paid: r.paid,
            startsOn: r.starts_on,
            endsOn: r.ends_on,
            halfDay: r.half_day,
            days: n(r.days),
            reason: r.reason,
            status: r.status,
            decisionNote: r.decision_note,
            requestedAt: r.created_at.toISOString(),
            canDecide: r.status === 'pending' && r.requested_by_user_id !== userId,
          })),
      };
    });
  }

  @Post('requests/:requestId/approve')
  @RequirePermission(HR.APPROVE)
  @HttpCode(200)
  async approve(
    @Param('requestId') requestId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, requestId);
    const b = parse(z.object({ note: optText(300) }), body ?? {});
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const { r, staff } = await this.decidable(ctx, trx, id);
      const type = await trx
        .selectFrom('app.leave_type')
        .selectAll()
        .where('id', '=', r.leave_type_id)
        .executeTakeFirstOrThrow();
      await this.noOverlap(trx, r.staff_id, r.starts_on, r.ends_on, r.id, ['approved']);
      if (type.paid) {
        const settings = await this.hr.settings(trx, tenant);
        const bal = await this.hr.balance(
          trx,
          tenant.tenantId,
          r.staff_id,
          type,
          this.hr.yearStart(r.starts_on, settings),
        );
        const available = n(bal.granted) + n(bal.carried) + n(bal.adjusted) - n(bal.used);
        if (n(r.days) > available)
          throw new AppError(
            409,
            'insufficient_balance',
            `Only ${available} days of ${type.name} are left`,
            {
              available,
            },
          );
        await trx
          .updateTable('app.leave_balance')
          .set({ used: n(bal.used) + n(r.days), updated_at: new Date() })
          .where('id', '=', bal.id)
          .execute();
      }
      await trx
        .updateTable('app.leave_request')
        .set({
          status: 'approved',
          decided_by_user_id: userId,
          decided_at: new Date(),
          decision_note: b.note || null,
        })
        .where('id', '=', id)
        .execute();
      // The on-leave days become the attendance record (and payroll's source for unpaid days).
      const dates = await this.hr.workingDates(trx, staff.branch_id, r.starts_on, r.ends_on);
      const values = {
        status: 'on_leave' as const,
        source: 'leave' as const,
        leave_request_id: r.id,
        late_minutes: 0,
        marked_by_user_id: userId,
        updated_at: new Date(),
      };
      for (const d of dates)
        await trx
          .insertInto('app.staff_attendance')
          .values({
            tenant_id: tenant.tenantId,
            staff_id: r.staff_id,
            branch_id: staff.branch_id,
            on_date: d,
            ...values,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'staff_id', 'on_date']).doUpdateSet(values))
          .execute();
      await this.tellRequester(trx, tenant, staff, r, type.name, 'approved');
      const lessons = await this.lessonsOn(trx, r.staff_id, dates);
      if (lessons > 0) {
        const managers = (await this.hr.holdersFor(trx, SUBSTITUTIONS, staff)).filter(
          (m) => m !== staff.membership_id,
        );
        await this.notifications.queueForMembers(
          trx,
          tenant.tenantId,
          managers.map((membershipId) => ({
            membershipId,
            kind: 'cover_needed' as const,
            params: {
              organisation: tenant.name,
              staff: staff.full_name,
              from: r.starts_on,
              to: r.ends_on,
            },
            dedupeKey: `cover_needed:${r.id}`,
            channels: ['in_app', 'push'] as const,
            link: '/timetable/substitutions',
          })),
        );
      }
      await this.audit.record(
        trx,
        ctx,
        'hr.leave_approved',
        { type: 'leave_request', id },
        { staffId: r.staff_id, days: n(r.days), lessonsAffected: lessons },
      );
      return { id, status: 'approved', lessonsAffected: lessons };
    });
  }

  @Post('requests/:requestId/reject')
  @RequirePermission(HR.APPROVE)
  @HttpCode(200)
  async reject(
    @Param('requestId') requestId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, requestId);
    const b = parse(z.object({ note: text(300) }), body);
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const { r, staff } = await this.decidable(ctx, trx, id);
      await trx
        .updateTable('app.leave_request')
        .set({
          status: 'rejected',
          decided_by_user_id: requireSession(ctx).userId,
          decided_at: new Date(),
          decision_note: b.note,
        })
        .where('id', '=', id)
        .execute();
      const type = await trx
        .selectFrom('app.leave_type')
        .select('name')
        .where('id', '=', r.leave_type_id)
        .executeTakeFirstOrThrow();
      await this.tellRequester(trx, tenant, staff, r, type.name, 'rejected');
      await this.audit.record(trx, ctx, 'hr.leave_rejected', { type: 'leave_request', id }, b);
      return { id, status: 'rejected' };
    });
  }

  /**
   * The requester withdraws a pending request, or an approver cancels an approved one:
   * the balance is restored and the on-leave days removed. Days already paid in a
   * final payslip stay as they were paid (payroll reads the attendance at run time).
   */
  // No route permission: the requester needs hr.leave.request, an approver hr.leave.approve,
  // both checked against the staff record below.
  @Post('requests/:requestId/cancel')
  @HttpCode(200)
  async cancel(@Param('requestId') requestId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, requestId);
    const tenant = requireTenant(ctx);
    this.authz.checkEntitlement(tenant, HR.REQUEST);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const r = await this.locked(trx, id);
      const staff = await this.staffOf(trx, r.staff_id);
      const own =
        staff.user_id === userId && this.authz.can(ctx, HR.REQUEST, this.hr.target(staff));
      const approver =
        staff.user_id !== userId && this.authz.can(ctx, HR.APPROVE, this.hr.target(staff));
      if (!own && !approver) throw notFound('Leave request');
      if (r.status === 'pending') {
        if (!own && !approver)
          throw new AppError(403, 'forbidden', 'You cannot cancel this request');
      } else if (r.status === 'approved') {
        if (!approver)
          throw new AppError(403, 'approver_required', 'Ask an approver to cancel approved leave');
        const type = await trx
          .selectFrom('app.leave_type')
          .selectAll()
          .where('id', '=', r.leave_type_id)
          .executeTakeFirstOrThrow();
        if (type.paid) {
          const settings = await this.hr.settings(trx, tenant);
          const bal = await this.hr.balance(
            trx,
            tenant.tenantId,
            r.staff_id,
            type,
            this.hr.yearStart(r.starts_on, settings),
          );
          await trx
            .updateTable('app.leave_balance')
            .set({ used: Math.max(0, n(bal.used) - n(r.days)), updated_at: new Date() })
            .where('id', '=', bal.id)
            .execute();
        }
        await trx.deleteFrom('app.staff_attendance').where('leave_request_id', '=', r.id).execute();
      } else throw conflict('leave_decided', `This request is ${r.status}`);
      await trx
        .updateTable('app.leave_request')
        .set({ status: 'cancelled', cancelled_by_user_id: userId, cancelled_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hr.leave_cancelled',
        { type: 'leave_request', id },
        { was: r.status },
      );
      return { id, status: 'cancelled' };
    });
  }

  /** A manual correction to a staff member's balance for the current leave year. */
  @Post('balances/:staffId/adjust')
  @RequirePermission(HR.MANAGE)
  @HttpCode(200)
  async adjust(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const b = parse(
      z.object({
        leaveTypeId: uuid,
        days: z
          .number()
          .min(-366)
          .max(366)
          .multipleOf(0.5)
          .refine((d) => d !== 0, 'Not zero'),
        note: text(300),
      }),
      body,
    );
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, HR.MANAGE);
      if (s.user_id === requireSession(ctx).userId)
        throw new AppError(403, 'self_adjust', 'Someone else must adjust your balance');
      const type = await trx
        .selectFrom('app.leave_type')
        .selectAll()
        .where('id', '=', b.leaveTypeId)
        .executeTakeFirst();
      if (!type) throw notFound('Leave type');
      if (!type.paid) throw badRequest('unpaid_type', 'Unpaid leave has no balance');
      const settings = await this.hr.settings(trx, tenant);
      const bal = await this.hr.balance(
        trx,
        tenant.tenantId,
        id,
        type,
        this.hr.yearStart(this.hr.localNow(ctx).date, settings),
      );
      const adjusted = n(bal.adjusted) + b.days;
      if (n(bal.granted) + n(bal.carried) + adjusted < n(bal.used))
        throw badRequest('below_used', 'The balance cannot go below the days already taken');
      await trx
        .updateTable('app.leave_balance')
        .set({ adjusted, updated_at: new Date() })
        .where('id', '=', bal.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'hr.leave_balance_adjusted',
        { type: 'leave_balance', id: bal.id },
        { staffId: id, ...b },
      );
      return { adjusted };
    });
  }

  // ---------------------------------------------------------------- helpers

  private tenantWide(ctx: RequestContext) {
    if (!this.authz.can(ctx, HR.MANAGE, { branchId: null }))
      throw new AppError(
        403,
        'tenant_scope_required',
        'Leave types apply to the whole organisation',
      );
  }

  private async locked(trx: TenantTrx, id: string) {
    const r = (await trx
      .selectFrom('app.leave_request')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()) as RequestRow | undefined;
    if (!r) throw notFound('Leave request');
    return r;
  }

  private async staffOf(trx: TenantTrx, staffId: string) {
    return (await this.hr
      .staffQuery(trx)
      .where('st.id', '=', staffId)
      .executeTakeFirstOrThrow()) as StaffRow;
  }

  /** A pending request the caller may decide: in scope, and not their own. */
  private async decidable(ctx: RequestContext, trx: TenantTrx, id: string) {
    const r = await this.locked(trx, id);
    const staff = await this.staffOf(trx, r.staff_id);
    if (!this.authz.can(ctx, HR.APPROVE, this.hr.target(staff))) throw notFound('Leave request');
    if (r.status !== 'pending') throw conflict('leave_decided', `This request is ${r.status}`);
    const userId = requireSession(ctx).userId;
    if (r.requested_by_user_id === userId || staff.user_id === userId)
      throw new AppError(403, 'same_person', 'Someone other than the requester must decide');
    return { r, staff };
  }

  private async noOverlap(
    trx: TenantTrx,
    staffId: string,
    from: string,
    to: string,
    except: string | null,
    statuses: ('pending' | 'approved')[] = ['pending', 'approved'],
  ) {
    let q = trx
      .selectFrom('app.leave_request')
      .select('id')
      .where('staff_id', '=', staffId)
      .where('status', 'in', statuses)
      .where('starts_on', '<=', to)
      .where('ends_on', '>=', from);
    if (except) q = q.where('id', '<>', except);
    if (await q.executeTakeFirst())
      throw conflict('leave_overlap', 'Another leave request already covers some of these dates');
  }

  private async pendingDays(
    trx: TenantTrx,
    staffId: string,
    typeId: string,
    yearStart: string,
    except: string | null,
  ) {
    let q = trx
      .selectFrom('app.leave_request')
      .select((eb) => eb.fn.sum<string>('days').as('days'))
      .where('staff_id', '=', staffId)
      .where('leave_type_id', '=', typeId)
      .where('status', '=', 'pending')
      .where('starts_on', '>=', yearStart);
    if (except) q = q.where('id', '<>', except);
    return n((await q.executeTakeFirst())?.days);
  }

  /** Lessons the staff member is timetabled for on the given dates (current year). */
  private async lessonsOn(trx: TenantTrx, staffId: string, dates: readonly string[]) {
    if (!dates.length) return 0;
    const year = await trx
      .selectFrom('app.academic_year')
      .select('id')
      .where('is_current', '=', true)
      .executeTakeFirst();
    if (!year) return 0;
    const slots = await trx
      .selectFrom('app.timetable_slot')
      .select('weekday')
      .where('academic_year_id', '=', year.id)
      .where('staff_id', '=', staffId)
      .execute();
    return dates.reduce(
      (sum, d) => sum + slots.filter((s) => s.weekday === isoWeekday(d)).length,
      0,
    );
  }

  private async tellRequester(
    trx: TenantTrx,
    tenant: { tenantId: string; name: string },
    staff: StaffRow,
    r: RequestRow,
    type: string,
    decision: 'approved' | 'rejected',
  ) {
    if (!staff.membership_id) return;
    await this.notifications.queueForMembers(trx, tenant.tenantId, [
      {
        membershipId: staff.membership_id,
        kind: 'leave_decided',
        params: { organisation: tenant.name, type, from: r.starts_on, to: r.ends_on, decision },
        dedupeKey: `leave_decided:${r.id}`,
        channels: ['in_app', 'push'],
        link: '/hr',
      },
    ]);
  }
}

function spanDays(from: string, to: string) {
  return (
    Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1
  );
}
