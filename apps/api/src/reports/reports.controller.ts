import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { nextRunAt } from '@edusaas/domain';
import { NO_STUDENT } from '../attendance/attendance.service';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, forbidden, notFound } from '../common/errors';
import {
  Ctx,
  requireMember,
  requireSession,
  requireTenant,
  type RequestContext,
} from '../common/request-context';
import { parse, uuid } from '../common/validation';
import { TenantDb } from '../tenancy/tenant-db.service';
import { REPORTS, reportByKey, reportParams, type ReportDef } from './catalogue';
import { ReportsService } from './reports.service';

const VIEW = 'reports.view';
const SCHEDULE = 'reports.schedule';
const MAX_SCHEDULES_PER_MEMBER = 20;

const scheduleBody = z.object({
  reportKey: z.string().regex(/^[a-z][a-z_]{1,40}$/),
  params: reportParams.default({ period: 'this_month' }),
  format: z.enum(['pdf', 'xlsx', 'csv']),
  frequency: z.enum(['daily', 'weekly', 'monthly']),
  weekday: z.number().int().min(1).max(7).nullable().optional(),
  monthDay: z.number().int().min(1).max(28).nullable().optional(),
  hour: z.number().int().min(0).max(23),
  recipients: z.array(uuid).min(1).max(20),
});

/** Standard reports (download) and scheduled emailed reports (ADR 0011 §12). */
@Controller('v1')
export class ReportsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly reports: ReportsService,
  ) {}

  private def(ctx: RequestContext, key: string): ReportDef {
    const def = reportByKey(key);
    if (!def) throw notFound('Report');
    if (!this.reports.allowed(ctx, def)) throw forbidden();
    return def;
  }

  @Get('reports')
  @RequirePermission(VIEW)
  catalogue(@Ctx() ctx: RequestContext) {
    return {
      canSchedule: this.authz.holdsAnywhere(ctx, SCHEDULE),
      reports: REPORTS.filter((r) => this.reports.allowed(ctx, r)).map((r) => ({
        key: r.key,
        title: r.title,
        description: r.description,
        params: r.params,
      })),
    };
  }

  @Get('reports/:reportKey')
  @RequirePermission(VIEW)
  async run(
    @Param('reportKey') reportKey: string,
    @Query() query: Record<string, string>,
    @Ctx() ctx: RequestContext,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { format = 'json', ...rest } = query;
    const f = parse(z.enum(['json', 'pdf', 'xlsx', 'csv']), format);
    const def = this.def(ctx, reportKey);
    const params = parse(reportParams, rest);
    if (f === 'json') {
      const out = await this.reports.data(ctx, def, params);
      return {
        key: def.key,
        title: def.title,
        subtitle: out.subtitle,
        numeric: out.numeric,
        header: out.rows[0] ?? [],
        rows: out.rows.slice(1),
      };
    }
    const file = await this.reports.render(ctx, def, params, f);
    res.setHeader('content-type', file.contentType);
    res.setHeader('content-disposition', `attachment; filename="${file.filename}"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.send(Buffer.from(file.content));
  }

  // ---------------------------------------------------------------- schedules

  @Get('report-schedules')
  @RequirePermission(SCHEDULE)
  async schedules(@Ctx() ctx: RequestContext) {
    const me = requireMember(ctx).membershipId;
    const all = this.authz.can(ctx, SCHEDULE, { studentId: NO_STUDENT });
    return this.db.run(ctx, async (trx) => {
      let q = trx
        .selectFrom('app.report_schedule as s')
        .innerJoin('app.membership as m', 'm.id', 's.owner_membership_id')
        .innerJoin('identity.user_account as u', 'u.id', 'm.user_id')
        .selectAll('s')
        .select('u.display_name as owner_name')
        .orderBy('s.created_at', 'desc');
      if (!all) q = q.where('s.owner_membership_id', '=', me);
      const rows = await q.execute();
      const ids = rows.map((r) => r.id);
      const runs = ids.length
        ? await trx
            .selectFrom('app.report_run')
            .selectAll()
            .where('schedule_id', 'in', ids)
            .orderBy('started_at', 'desc')
            .limit(200)
            .execute()
        : [];
      return {
        schedules: rows.map((s) => ({
          id: s.id,
          reportKey: s.report_key,
          title: reportByKey(s.report_key)?.title ?? s.report_key,
          params: s.params,
          format: s.format,
          frequency: s.frequency,
          weekday: s.weekday,
          monthDay: s.month_day,
          hour: s.hour,
          recipients: s.recipients.length,
          recipientIds: s.recipients,
          owner: s.owner_name,
          mine: s.owner_membership_id === me,
          status: s.status,
          pausedReason: s.paused_reason,
          nextRunAt: s.next_run_at,
          lastRunAt: s.last_run_at,
          runs: runs
            .filter((r) => r.schedule_id === s.id)
            .slice(0, 5)
            .map((r) => ({
              at: r.started_at,
              status: r.status,
              rows: r.rows,
              recipients: r.recipients,
              error: r.error,
            })),
        })),
      };
    });
  }

  @Get('report-schedules/recipients')
  @RequirePermission(SCHEDULE)
  async recipients(@Query() query: unknown, @Ctx() ctx: RequestContext) {
    const q = parse(z.object({ reportKey: z.string().max(41) }), query);
    const def = this.def(ctx, q.reportKey);
    return this.db.run(ctx, async (trx) => ({
      recipients: await this.reports.recipientOptions(trx, def),
    }));
  }

  private validate(b: z.infer<typeof scheduleBody>) {
    if (b.params.period === 'custom')
      throw badRequest(
        'relative_period',
        'A schedule needs a period such as "last 7 days", not fixed dates',
      );
    if ((b.frequency === 'weekly') !== (b.weekday != null))
      throw badRequest('weekday', 'Choose the weekday for a weekly schedule');
    if ((b.frequency === 'monthly') !== (b.monthDay != null))
      throw badRequest('month_day', 'Choose the day of the month for a monthly schedule');
  }

  @Post('report-schedules')
  @RequirePermission(SCHEDULE)
  async create(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(scheduleBody, body);
    this.validate(b);
    const def = this.def(ctx, b.reportKey);
    const tenant = requireTenant(ctx);
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const count = await trx
        .selectFrom('app.report_schedule')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('owner_membership_id', '=', me)
        .executeTakeFirstOrThrow();
      if (Number(count.n) >= MAX_SCHEDULES_PER_MEMBER)
        throw badRequest('too_many', `At most ${MAX_SCHEDULES_PER_MEMBER} schedules each`);
      const allowed = (await this.reports.recipientOptions(trx, def)).map((r) => r.membershipId);
      const bad = b.recipients.filter((r) => !allowed.includes(r));
      if (bad.length)
        throw badRequest(
          'recipient_not_allowed',
          'Every recipient must be a member who can see this report and has an email address',
        );
      const timing = {
        frequency: b.frequency,
        weekday: b.weekday ?? null,
        monthDay: b.monthDay ?? null,
        hour: b.hour,
      };
      const row = await trx
        .insertInto('app.report_schedule')
        .values({
          tenant_id: tenant.tenantId,
          report_key: def.key,
          params: JSON.stringify(b.params),
          format: b.format,
          frequency: b.frequency,
          weekday: timing.weekday,
          month_day: timing.monthDay,
          hour: b.hour,
          recipients: [...new Set(b.recipients)],
          owner_membership_id: me,
          owner_user_id: requireSession(ctx).userId,
          next_run_at: nextRunAt(timing, new Date(), tenant.timezone),
        })
        .returning(['id', 'next_run_at'])
        .executeTakeFirstOrThrow();
      await this.audit.record(
        trx,
        ctx,
        'report_schedule.created',
        { type: 'report_schedule', id: row.id },
        { report: def.key, recipients: b.recipients.length },
      );
      return { id: row.id, nextRunAt: row.next_run_at };
    });
  }

  private async owned(ctx: RequestContext, id: string) {
    const me = requireMember(ctx).membershipId;
    return this.db.run(ctx, async (trx) => {
      const s = await trx
        .selectFrom('app.report_schedule')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!s) throw notFound('Schedule');
      // The owner, or someone holding scheduling for the whole organisation.
      if (s.owner_membership_id !== me && !this.authz.can(ctx, SCHEDULE, { studentId: NO_STUDENT }))
        throw notFound('Schedule');
      return s;
    });
  }

  @Post('report-schedules/:reportScheduleId/status')
  @HttpCode(200)
  @RequirePermission(SCHEDULE)
  async setStatus(
    @Param('reportScheduleId') reportScheduleId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, reportScheduleId);
    const b = parse(z.object({ status: z.enum(['active', 'paused']) }), body);
    const s = await this.owned(ctx, id);
    const tenant = requireTenant(ctx);
    if (b.status === 'active') {
      // Resuming checks access again: the owner must still be allowed the report.
      const def = reportByKey(s.report_key);
      if (
        !def ||
        s.owner_membership_id !== requireMember(ctx).membershipId ||
        !this.reports.allowed(ctx, def)
      )
        throw forbidden('Only the owner, who can still see the report, can resume it');
    }
    return this.db.run(ctx, async (trx) => {
      const next = nextRunAt(
        { frequency: s.frequency, weekday: s.weekday, monthDay: s.month_day, hour: s.hour },
        new Date(),
        tenant.timezone,
      );
      await trx
        .updateTable('app.report_schedule')
        .set(
          b.status === 'active'
            ? { status: 'active', paused_reason: null, next_run_at: next }
            : { status: 'paused', paused_reason: 'Paused by a person.' },
        )
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        `report_schedule.${b.status === 'active' ? 'resumed' : 'paused'}`,
        { type: 'report_schedule', id },
        {},
      );
      return { status: b.status };
    });
  }

  @Delete('report-schedules/:reportScheduleId')
  @RequirePermission(SCHEDULE)
  async remove(@Param('reportScheduleId') reportScheduleId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, reportScheduleId);
    await this.owned(ctx, id);
    return this.db.run(ctx, async (trx) => {
      await trx.deleteFrom('app.report_run').where('schedule_id', '=', id).execute();
      await trx.deleteFrom('app.report_schedule').where('id', '=', id).execute();
      await this.audit.record(
        trx,
        ctx,
        'report_schedule.deleted',
        { type: 'report_schedule', id },
        {},
      );
      return { deleted: true };
    });
  }

  /** Runs a schedule now (owner only), as the clock would. */
  @Post('report-schedules/:reportScheduleId/run')
  @HttpCode(200)
  @RequirePermission(SCHEDULE)
  async runNow(@Param('reportScheduleId') reportScheduleId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, reportScheduleId);
    const s = await this.owned(ctx, id);
    if (s.status !== 'active') throw badRequest('paused', 'Resume the schedule first');
    await this.db.run(ctx, (trx) =>
      trx
        .updateTable('app.report_schedule')
        .set({ next_run_at: new Date(Date.now() - 1000) })
        .where('id', '=', id)
        .execute(),
    );
    const ran = await this.reports.runDue(requireTenant(ctx).tenantId, REPORTS);
    return { ran };
  }
}
