import { randomUUID } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from '@edusaas/config';
import { renderPayslipPdf } from '@edusaas/data-jobs';

import { decryptSecret, encryptSecret } from '@edusaas/identity';
import {
  accrualLines,
  monthPeriod,
  periodFromMonth,
  profileFor,
  salaryLines,
  type PayslipLine,
} from '@edusaas/payroll';
import type { Target } from '@edusaas/permissions';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { AppError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { isoDate, optText } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { DataJobsService } from '../data/data-jobs.service';
import { API_ENV, type ApiEnv } from '../env';
import { FeeEventsService } from '../fees/fee-events.service';
import {
  FeesService,
  formatMoney,
  type GatewayAccountRow,
  PLATFORM_FLAG,
} from '../fees/fees.service';
import { ACCOUNTS, LedgerService, type EntryInput } from '../fees/ledger.service';
import { FeatureFlags } from '../flags/feature-flags.service';
import { HrService, n, type StaffRow } from '../hr/hr.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { settlePayrollRun } from './payroll-settle';

export const PAY = { VIEW: 'payroll.view', MANAGE: 'payroll.manage', RUN: 'payroll.run' } as const;
const NO_STUDENT = '00000000-0000-0000-0000-000000000000';
const runTarget = (branchId: string | null): Target => ({ branchId, studentId: NO_STUDENT });

type RunRow = {
  id: string;
  branch_id: string | null;
  period_start: string;
  currency: string;
  status: 'draft' | 'computing' | 'computed' | 'approved' | 'paying' | 'paid' | 'cancelled';
  job_id: string | null;
  provider: string | null;
  staff_count: number;
  gross_minor: string;
  statutory_minor: string;
  other_deductions_minor: string;
  net_minor: string;
  employer_minor: string;
  exceptions: Record<string, unknown>[];
  error: string | null;
  pay_mode: 'bypass' | 'platform' | null;
  created_by_user_id: string;
  computed_by_user_id: string | null;
  computed_at: Date | null;
  approved_by_user_id: string | null;
  approved_at: Date | null;
  paid_at: Date | null;
  created_at: Date;
};

type Dispatch = {
  account: GatewayAccountRow;
  payouts: { id: string; amount: number; currency: string; name: string; account: string }[];
};

/**
 * Pay profiles, salary structures and the monthly payroll run (ADR 0013 §3, §4).
 * Statutory figures come from the provider, as returned; the run's approver is the
 * second person, and payouts land in the ledger through the salary payable account.
 */
@Controller('v1/payroll')
export class PayrollController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly hr: HrService,
    private readonly jobs: DataJobsService,
    private readonly ledger: LedgerService,
    private readonly fees: FeesService,
    private readonly events: FeeEventsService,
    private readonly flags: FeatureFlags,
    private readonly notifications: NotificationsService,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  // ---------------------------------------------------------------- set-up

  /** Staff in scope with their pay profile and current structure. */
  @Get('staff')
  @RequirePermission(PAY.MANAGE)
  async staffList(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext) {
    const f = parse(z.object({ branchId: uuid.optional() }), q);
    return this.db.run(ctx, async (trx) => {
      let query = this.hr.staffQuery(trx).where('st.status', '=', 'active');
      if (f.branchId) query = query.where('st.branch_id', '=', f.branchId);
      const staff = ((await query.orderBy('st.full_name').execute()) as StaffRow[]).filter((s) =>
        this.authz.can(ctx, PAY.MANAGE, this.hr.target(s)),
      );
      const ids = staff.map((s) => s.id);
      const profiles = ids.length
        ? await trx.selectFrom('app.pay_profile').selectAll().where('staff_id', 'in', ids).execute()
        : [];
      const structures = ids.length
        ? await trx
            .selectFrom('app.salary_structure')
            .select(['staff_id', 'effective_from', 'lines'])
            .distinctOn('staff_id')
            .where('staff_id', 'in', ids)
            .orderBy('staff_id')
            .orderBy('effective_from', 'desc')
            .execute()
        : [];
      return {
        country: requireTenant(ctx).country,
        currency: requireTenant(ctx).currency,
        staff: staff.map((s) => {
          const p = profiles.find((x) => x.staff_id === s.id);
          const st = structures.find((x) => x.staff_id === s.id);
          const lines = (st?.lines ?? []) as { kind: string; amountMinor: number }[];
          return {
            staffId: s.id,
            name: s.full_name,
            employeeNo: s.employee_no,
            designation: s.designation,
            profile: p ? { payMode: p.pay_mode, accountLast4: p.payee_account_last4 } : null,
            structure: st
              ? {
                  effectiveFrom: st.effective_from,
                  monthlyGrossMinor: lines
                    .filter((l) => l.kind === 'earning')
                    .reduce((a, l) => a + l.amountMinor, 0),
                }
              : null,
          };
        }),
      };
    });
  }

  /** One staff member's pay set-up and payslips; staff see their own (final payslips only). */
  @Get('staff/:staffId')
  @RequirePermission(PAY.VIEW)
  async staffDetail(@Param('staffId') staffId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, staffId);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, PAY.VIEW);
      const manage = this.authz.can(ctx, PAY.MANAGE, this.hr.target(s));
      const p = await trx
        .selectFrom('app.pay_profile')
        .selectAll()
        .where('staff_id', '=', id)
        .executeTakeFirst();
      const structures = await trx
        .selectFrom('app.salary_structure')
        .selectAll()
        .where('staff_id', '=', id)
        .orderBy('effective_from', 'desc')
        .execute();
      return {
        staff: {
          id: s.id,
          name: s.full_name,
          employeeNo: s.employee_no,
          designation: s.designation,
        },
        country: requireTenant(ctx).country,
        currency: requireTenant(ctx).currency,
        profile: p
          ? {
              payeeName: p.payee_name,
              accountLast4: p.payee_account_last4,
              payMode: p.pay_mode,
              statutory: p.statutory,
              updatedAt: p.updated_at.toISOString(),
            }
          : null,
        structures: structures.map((x) => ({
          id: x.id,
          effectiveFrom: x.effective_from,
          currency: x.currency,
          lines: x.lines,
          note: x.note,
          createdAt: x.created_at.toISOString(),
        })),
        payslips: await this.payslipList(trx, id, manage),
        can: { manage },
      };
    });
  }

  /** The caller's own final payslips. */
  @Get('me')
  @RequirePermission(PAY.VIEW)
  async mine(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const me = await this.hr.me(ctx, trx);
      this.authz.authorize(ctx, PAY.VIEW, this.hr.target(me));
      return { payslips: await this.payslipList(trx, me.id, false) };
    });
  }

  /** The account number is encrypted at rest; only its last four characters come back. */
  @Put('staff/:staffId/profile')
  @RequirePermission(PAY.MANAGE)
  async saveProfile(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const tenant = requireTenant(ctx);
    const country = this.country(tenant.country);
    const b = parse(
      z.object({
        payeeName: z.string().trim().min(1).max(120),
        /** Omit to keep the stored account; null removes it. */
        account: z
          .string()
          .trim()
          .regex(/^[A-Za-z0-9 :/.-]{4,64}$/, 'Use 4-64 letters, digits, spaces or : / . -')
          .nullable()
          .optional(),
        payMode: z.enum(['bypass', 'platform']),
        statutory: z.record(z.string(), z.unknown()),
      }),
      body,
    );
    const statutory = parse(profileFor(country), b.statutory);
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, PAY.MANAGE);
      if (s.user_id === requireSession(ctx).userId)
        throw new AppError(403, 'self_pay_profile', 'Someone else must set up your pay');
      const current = await trx
        .selectFrom('app.pay_profile')
        .selectAll()
        .where('staff_id', '=', id)
        .executeTakeFirst();
      const account =
        b.account === undefined
          ? { enc: current?.payee_account_enc ?? null, last4: current?.payee_account_last4 ?? null }
          : b.account === null
            ? { enc: null, last4: null }
            : {
                enc: encryptSecret(this.env.MFA_ENCRYPTION_KEY, b.account),
                last4: b.account.replace(/\s/g, '').slice(-4),
              };
      if (b.payMode === 'platform' && !account.enc)
        throw badRequest('payee_account_required', 'Paying through the platform needs the account');
      const values = {
        country,
        payee_name: b.payeeName,
        payee_account_enc: account.enc,
        payee_account_last4: account.last4,
        pay_mode: b.payMode,
        statutory: JSON.stringify(statutory),
        updated_by_user_id: requireSession(ctx).userId,
        updated_at: new Date(),
      };
      await trx
        .insertInto('app.pay_profile')
        .values({ staff_id: id, tenant_id: tenant.tenantId, ...values })
        .onConflict((oc) => oc.column('staff_id').doUpdateSet(values))
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'payroll.profile_updated',
        { type: 'staff', id },
        { payMode: b.payMode, accountChanged: b.account !== undefined, statutory },
      );
      return { payeeName: b.payeeName, accountLast4: account.last4, payMode: b.payMode, statutory };
    });
  }

  /** A new structure version; versions are never edited. */
  @Post('staff/:staffId/structures')
  @RequirePermission(PAY.MANAGE)
  async addStructure(
    @Param('staffId') staffId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    const tenant = requireTenant(ctx);
    const country = this.country(tenant.country);
    const b = parse(
      z.object({ effectiveFrom: isoDate, lines: salaryLines, note: optText(300) }),
      body,
    );
    if (country === 'IN' && !b.lines.some((l) => l.code === 'BASIC' && l.kind === 'earning'))
      throw badRequest('basic_required', 'An Indian salary structure needs a BASIC earning');
    return this.db.run(ctx, async (trx) => {
      const s = await this.hr.staff(ctx, trx, id, PAY.MANAGE);
      if (s.user_id === requireSession(ctx).userId)
        throw new AppError(403, 'self_structure', 'Someone else must set your salary');
      // A month already paid in a final payslip keeps the structure it was paid on.
      const paid = await trx
        .selectFrom('app.payslip')
        .select('period_start')
        .where('staff_id', '=', id)
        .where('status', '=', 'final')
        .orderBy('period_start', 'desc')
        .executeTakeFirst();
      if (paid && b.effectiveFrom <= monthPeriod(paid.period_start).end)
        throw conflict('period_paid', `Payroll is final up to ${paid.period_start.slice(0, 7)}`);
      const row = await trx
        .insertInto('app.salary_structure')
        .values({
          tenant_id: tenant.tenantId,
          staff_id: id,
          effective_from: b.effectiveFrom,
          currency: tenant.currency,
          lines: JSON.stringify(b.lines),
          note: b.note || null,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23505')
            throw conflict('structure_exists', 'A structure already starts on this date');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'payroll.structure_added',
        { type: 'salary_structure', id: row.id },
        { staffId: id, effectiveFrom: b.effectiveFrom, lines: b.lines },
      );
      return { id: row.id };
    });
  }

  // ---------------------------------------------------------------- runs

  @Get('runs')
  @RequirePermission(PAY.RUN)
  async runs(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = (await trx
        .selectFrom('app.payroll_run')
        .selectAll()
        .orderBy('period_start', 'desc')
        .orderBy('created_at', 'desc')
        .limit(120)
        .execute()) as RunRow[];
      const branches = await trx.selectFrom('app.branch').select(['id', 'name']).execute();
      return {
        provider: this.env.PAYROLL_PROVIDER,
        tenantWide: this.authz.can(ctx, PAY.RUN, runTarget(null)),
        branches: branches.filter((b) => this.authz.can(ctx, PAY.RUN, runTarget(b.id))),
        runs: rows
          .filter((r) => this.authz.can(ctx, PAY.RUN, runTarget(r.branch_id)))
          .map((r) => this.runSummary(r, branches)),
      };
    });
  }

  @Post('runs')
  @RequirePermission(PAY.RUN)
  async createRun(@Body() body: unknown, @Ctx() ctx: RequestContext) {
    const b = parse(z.object({ month: z.string(), branchId: uuid.nullable().optional() }), body);
    const period = periodFromMonth(b.month);
    if (!period) throw badRequest('bad_month', 'Use YYYY-MM');
    const tenant = requireTenant(ctx);
    this.country(tenant.country);
    const branchId = b.branchId ?? null;
    if (!this.authz.can(ctx, PAY.RUN, runTarget(branchId))) throw forbidden();
    return this.db.run(ctx, async (trx) => {
      if (branchId) {
        const br = await trx
          .selectFrom('app.branch')
          .select('id')
          .where('id', '=', branchId)
          .executeTakeFirst();
        if (!br) throw notFound('Branch');
      }
      const today = this.hr.localNow(ctx).date;
      if (period > today)
        throw badRequest('future_month', 'A run can start from the first of its month');
      const row = await trx
        .insertInto('app.payroll_run')
        .values({
          tenant_id: tenant.tenantId,
          branch_id: branchId,
          period_start: period,
          currency: tenant.currency,
          created_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23505')
            throw conflict('run_exists', 'A run for this month and scope already exists');
          throw e;
        });
      await this.audit.record(
        trx,
        ctx,
        'payroll.run_created',
        { type: 'payroll_run', id: row.id },
        { period, branchId },
      );
      return { id: row.id };
    });
  }

  @Get('runs/:runId')
  @RequirePermission(PAY.RUN)
  async run(@Param('runId') runId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, runId);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const r = await this.loadRun(ctx, trx, id);
      const branches = await trx.selectFrom('app.branch').select(['id', 'name']).execute();
      const slips = await trx
        .selectFrom('app.payslip as s')
        .innerJoin('app.staff as st', 'st.id', 's.staff_id')
        .select([
          's.id',
          's.staff_id',
          'st.full_name',
          'st.employee_no',
          's.status',
          's.days_in_period',
          's.payable_days',
          's.lop_days',
          's.gross_minor',
          's.statutory_minor',
          's.other_deductions_minor',
          's.net_minor',
          's.employer_minor',
        ])
        .where('s.run_id', '=', id)
        .where('s.status', '<>', 'void')
        .orderBy('st.full_name')
        .execute();
      const payouts = slips.length
        ? await trx
            .selectFrom('app.payout')
            .select(['payslip_id', 'status', 'failure_reason', 'created_at'])
            .where('payslip_id', 'is not', null)
            .where(
              'payslip_id',
              'in',
              slips.map((s) => s.id),
            )
            .orderBy('created_at', 'desc')
            .execute()
        : [];
      const job = r.job_id
        ? await trx
            .selectFrom('app.data_job')
            .select(['status', 'attempts', 'error'])
            .where('id', '=', r.job_id)
            .executeTakeFirst()
        : null;
      return {
        run: this.runSummary(r, branches),
        exceptions: r.exceptions,
        error: r.error,
        job: job ? { status: job.status, error: job.error } : null,
        payslips: slips.map((s) => {
          const p = payouts.find((x) => x.payslip_id === s.id);
          return {
            id: s.id,
            staffId: s.staff_id,
            name: s.full_name,
            employeeNo: s.employee_no,
            status: s.status,
            daysInPeriod: s.days_in_period,
            payableDays: n(s.payable_days),
            lopDays: n(s.lop_days),
            grossMinor: n(s.gross_minor),
            statutoryMinor: n(s.statutory_minor),
            otherDeductionsMinor: n(s.other_deductions_minor),
            netMinor: n(s.net_minor),
            employerMinor: n(s.employer_minor),
            payout: p ? { status: p.status, failureReason: p.failure_reason } : null,
          };
        }),
        can: {
          compute:
            (r.status === 'draft' || r.status === 'computed') &&
            this.env.PAYROLL_PROVIDER !== 'none',
          approve: r.status === 'computed' && r.computed_by_user_id !== userId && r.staff_count > 0,
          pay: r.status === 'approved',
          cancel: r.status === 'draft' || r.status === 'computed',
        },
      };
    });
  }

  /** Starts (or restarts) the computation as a background job. */
  @Post('runs/:runId/compute')
  @RequirePermission(PAY.RUN)
  @HttpCode(202)
  async compute(@Param('runId') runId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, runId);
    const tenant = requireTenant(ctx);
    if (this.env.PAYROLL_PROVIDER === 'none')
      throw new AppError(503, 'no_payroll_provider', 'No payroll provider is configured');
    const job = await this.db.run(ctx, async (trx) => {
      const r = await this.loadRun(ctx, trx, id, true);
      if (r.status !== 'draft' && r.status !== 'computed')
        throw conflict('run_state', `This run is ${r.status}`);
      const j = await this.jobs.create(trx, tenant.tenantId, {
        kind: 'payroll_compute',
        params: { runId: id },
        requestedByUserId: requireSession(ctx).userId,
      });
      await trx
        .updateTable('app.payroll_run')
        .set({
          status: 'computing',
          job_id: j.id,
          computed_by_user_id: requireSession(ctx).userId,
          error: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'payroll.run_computing',
        { type: 'payroll_run', id },
        { jobId: j.id },
      );
      return j;
    });
    this.jobs.wake(tenant.tenantId, job.id);
    return { id, status: 'computing', jobId: job.id };
  }

  @Post('runs/:runId/cancel')
  @RequirePermission(PAY.RUN)
  @HttpCode(200)
  async cancel(@Param('runId') runId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, runId);
    return this.db.run(ctx, async (trx) => {
      const r = await this.loadRun(ctx, trx, id, true);
      if (r.status !== 'draft' && r.status !== 'computed')
        throw conflict('run_state', `A ${r.status} run cannot be cancelled`);
      await trx
        .deleteFrom('app.payslip')
        .where('run_id', '=', id)
        .where('status', '=', 'draft')
        .execute();
      await trx
        .updateTable('app.payroll_run')
        .set({ status: 'cancelled', updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'payroll.run_cancelled', { type: 'payroll_run', id });
      return { id, status: 'cancelled' };
    });
  }

  /**
   * The second person approves: payslips become final, one accrual entry is posted,
   * and staff are told their payslip is ready.
   */
  @Post('runs/:runId/approve')
  @RequirePermission(PAY.RUN)
  @HttpCode(200)
  async approve(@Param('runId') runId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, runId);
    const tenant = requireTenant(ctx);
    const userId = requireSession(ctx).userId;
    return this.db.run(ctx, async (trx) => {
      const r = await this.loadRun(ctx, trx, id, true);
      if (r.status !== 'computed') throw conflict('run_state', `This run is ${r.status}`);
      if (r.computed_by_user_id === userId)
        throw new AppError(
          403,
          'same_person',
          'Someone other than the person who computed it must approve',
        );
      const slips = await trx
        .selectFrom('app.payslip')
        .select(['id', 'staff_id', 'lines', 'net_minor'])
        .where('run_id', '=', id)
        .where('status', '=', 'draft')
        .execute();
      if (!slips.length) throw conflict('no_payslips', 'This run has no payslips to approve');
      await trx
        .updateTable('app.payslip')
        .set({ status: 'final', published_at: new Date() })
        .where('run_id', '=', id)
        .where('status', '=', 'draft')
        .execute();
      const a = accrualLines(
        slips.map((s) => ({
          lines: s.lines as unknown as PayslipLine[],
          netMinor: n(s.net_minor),
        })),
      );
      const lines: EntryInput['lines'] = [
        { account: ACCOUNTS.salaryExpense, amountMinor: a.gross },
        { account: ACCOUNTS.employerContributions, amountMinor: a.employer },
        { account: ACCOUNTS.salaryPayable, amountMinor: -a.net },
        ...a.statutory.map((s) => ({
          account: ACCOUNTS.statutoryPayable(s.code, s.label),
          amountMinor: -s.amountMinor,
        })),
        { account: ACCOUNTS.payrollDeductions, amountMinor: -a.other },
      ].filter((l) => l.amountMinor !== 0);
      const period = r.period_start.slice(0, 7);
      await this.ledger.post(trx, {
        tenantId: tenant.tenantId,
        branchId: r.branch_id,
        kind: 'payroll_accrual',
        occurredOn: monthPeriod(r.period_start).end,
        memo: `Payroll ${period}`,
        sourceType: 'payroll_run',
        sourceId: id,
        idempotencyKey: `payroll_run:${id}:accrual`,
        currency: r.currency,
        userId,
        lines,
      });
      await trx
        .updateTable('app.payroll_run')
        .set({
          status: 'approved',
          approved_by_user_id: userId,
          approved_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      const members = await trx
        .selectFrom('app.staff')
        .select(['id', 'membership_id'])
        .where(
          'id',
          'in',
          slips.map((s) => s.staff_id),
        )
        .where('membership_id', 'is not', null)
        .execute();
      const slipOf = new Map(slips.map((s) => [s.staff_id, s.id]));
      await this.notifications.queueForMembers(
        trx,
        tenant.tenantId,
        members.map((m) => ({
          membershipId: m.membership_id,
          kind: 'payslip_ready' as const,
          params: { organisation: tenant.name, period: monthLabel(r.period_start) },
          dedupeKey: `payslip_ready:${slipOf.get(m.id)}`,
          channels: ['in_app', 'push'] as const,
          link: '/hr',
        })),
      );
      await this.audit.record(
        trx,
        ctx,
        'payroll.run_approved',
        { type: 'payroll_run', id },
        { payslips: slips.length, grossMinor: a.gross, netMinor: a.net, employerMinor: a.employer },
      );
      return { id, status: 'approved', payslips: slips.length };
    });
  }

  /**
   * One salary payout per final payslip with something to pay, in each staff member's
   * pay mode. Outside the platform they are recorded as paid; through the platform the
   * whole run is debited from the platform balance first and then sent to the gateway.
   */
  @Post('runs/:runId/pay')
  @RequirePermission(PAY.RUN)
  @HttpCode(200)
  async pay(@Param('runId') runId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, runId);
    const tenant = requireTenant(ctx);
    let dispatch: Dispatch | null = null;
    const result = await this.db.run(ctx, async (trx) => {
      const r = await this.loadRun(ctx, trx, id, true);
      if (r.status !== 'approved') throw conflict('run_state', `This run is ${r.status}`);
      const slips = await trx
        .selectFrom('app.payslip')
        .select(['id', 'staff_id', 'branch_id', 'net_minor'])
        .where('run_id', '=', id)
        .where('status', '=', 'final')
        .where('net_minor', '>', '0')
        .execute();
      const profiles = new Map(
        (
          await trx
            .selectFrom('app.pay_profile')
            .selectAll()
            .where(
              'staff_id',
              'in',
              slips.length
                ? slips.map((s) => s.staff_id)
                : ['00000000-0000-0000-0000-000000000000'],
            )
            .execute()
        ).map((p) => [p.staff_id, p]),
      );
      const missing = slips.filter((s) => {
        const p = profiles.get(s.staff_id);
        return !p || (p.pay_mode === 'platform' && !p.payee_account_enc);
      });
      if (missing.length)
        throw new AppError(409, 'payee_missing', 'Some staff have no pay profile or account', {
          staffIds: missing.map((s) => s.staff_id),
        });
      const anyPlatform = slips.some((s) => profiles.get(s.staff_id)!.pay_mode === 'platform');
      const account = anyPlatform ? await this.platformAccount(trx, tenant.tenantId) : null;
      const made = await this.createPayouts(ctx, trx, r, slips, profiles, account);
      if (account) dispatch = { account, payouts: made.platform };
      await trx
        .updateTable('app.payroll_run')
        .set({
          status: 'paying',
          pay_mode: anyPlatform ? 'platform' : 'bypass',
          paid_by_user_id: requireSession(ctx).userId,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      const settled = await settlePayrollRun(trx, id);
      await this.audit.record(
        trx,
        ctx,
        'payroll.run_paid',
        { type: 'payroll_run', id },
        { payouts: made.count, platform: made.platform.length },
      );
      return { id, status: settled ? 'paid' : 'paying', payouts: made.count };
    });
    if (dispatch) await this.dispatch(ctx, dispatch, id);
    return dispatch ? this.status(ctx, id, result.payouts) : result;
  }

  /** Sends a failed salary payout again (for example after the account was corrected). */
  @Post('payslips/:payslipId/resend')
  @RequirePermission(PAY.RUN)
  @HttpCode(200)
  async resend(@Param('payslipId') payslipId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, payslipId);
    const tenant = requireTenant(ctx);
    let dispatch: Dispatch | null = null;
    const result = await this.db.run(ctx, async (trx) => {
      const slip = await trx
        .selectFrom('app.payslip')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!slip) throw notFound('Payslip');
      const r = await this.loadRun(ctx, trx, slip.run_id, true);
      if (r.status !== 'paying' || slip.status !== 'final')
        throw conflict('run_state', `This run is ${r.status}`);
      const live = await trx
        .selectFrom('app.payout')
        .select('status')
        .where('payslip_id', '=', id)
        .where('status', '<>', 'failed')
        .executeTakeFirst();
      if (live) throw conflict('payout_live', `This payslip's payout is ${live.status}`);
      const p = await trx
        .selectFrom('app.pay_profile')
        .selectAll()
        .where('staff_id', '=', slip.staff_id)
        .executeTakeFirst();
      if (!p || (p.pay_mode === 'platform' && !p.payee_account_enc))
        throw new AppError(409, 'payee_missing', 'The staff member has no pay profile or account', {
          staffIds: [slip.staff_id],
        });
      const account =
        p.pay_mode === 'platform' ? await this.platformAccount(trx, tenant.tenantId) : null;
      const made = await this.createPayouts(
        ctx,
        trx,
        r,
        [slip],
        new Map([[p.staff_id, p]]),
        account,
      );
      if (account) dispatch = { account, payouts: made.platform };
      await settlePayrollRun(trx, r.id);
      await this.audit.record(trx, ctx, 'payroll.payout_resent', { type: 'payslip', id });
      return { runId: r.id };
    });
    if (dispatch) await this.dispatch(ctx, dispatch, result.runId);
    return this.status(ctx, result.runId, 1);
  }

  // ---------------------------------------------------------------- payslips

  @Get('payslips/:payslipId')
  @RequirePermission(PAY.VIEW)
  async payslip(@Param('payslipId') payslipId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, payslipId);
    return this.db.run(ctx, async (trx) => {
      const { slip, staff } = await this.visibleSlip(ctx, trx, id);
      const lines = slip.lines as unknown as PayslipLine[];
      const payout = await trx
        .selectFrom('app.payout')
        .select(['status', 'paid_at'])
        .where('payslip_id', '=', id)
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      return {
        id: slip.id,
        runId: slip.run_id,
        period: slip.period_start.slice(0, 7),
        status: slip.status,
        currency: slip.currency,
        staff: {
          id: staff.id,
          name: staff.full_name,
          employeeNo: staff.employee_no,
          designation: staff.designation,
        },
        days: {
          inPeriod: slip.days_in_period,
          employed: n(slip.days_employed),
          payable: n(slip.payable_days),
          lop: n(slip.lop_days),
        },
        lines,
        grossMinor: n(slip.gross_minor),
        statutoryMinor: n(slip.statutory_minor),
        otherDeductionsMinor: n(slip.other_deductions_minor),
        netMinor: n(slip.net_minor),
        employerMinor: n(slip.employer_minor),
        provider: slip.provider,
        payout: payout
          ? { status: payout.status, paidAt: payout.paid_at?.toISOString() ?? null }
          : null,
      };
    });
  }

  /** The PDF, drawn from the stored lines of a final payslip. */
  @Get('payslips/:payslipId/pdf')
  @RequirePermission(PAY.VIEW)
  async pdf(
    @Param('payslipId') payslipId: string,
    @Ctx() ctx: RequestContext,
    @Res() res: Response,
  ) {
    const id = parse(uuid, payslipId);
    const tenant = requireTenant(ctx);
    const bytes = await this.db.run(ctx, async (trx) => {
      const { slip, staff } = await this.visibleSlip(ctx, trx, id);
      if (slip.status !== 'final')
        throw conflict('payslip_draft', 'Only a final payslip has a PDF');
      const branch = await trx
        .selectFrom('app.branch')
        .select('name')
        .where('id', '=', slip.branch_id)
        .executeTakeFirst();
      const payout = await trx
        .selectFrom('app.payout')
        .select('paid_at')
        .where('payslip_id', '=', id)
        .where('status', '=', 'paid')
        .executeTakeFirst();
      const lines = slip.lines as unknown as PayslipLine[];
      const money = (v: number) => formatMoney(v, slip.currency);
      const line = (l: PayslipLine) => ({ label: l.name, amount: money(l.amountMinor) });
      await this.audit.record(trx, ctx, 'payroll.payslip_downloaded', { type: 'payslip', id });
      return renderPayslipPdf({
        tenantName: tenant.name,
        period: monthLabel(slip.period_start),
        staff: {
          name: staff.full_name,
          employeeNo: staff.employee_no,
          designation: staff.designation,
          branch: branch?.name ?? '',
        },
        days: {
          inPeriod: slip.days_in_period,
          payable: String(n(slip.payable_days)),
          lop: String(n(slip.lop_days)),
        },
        earnings: lines.filter((l) => l.kind === 'earning').map(line),
        deductions: lines.filter((l) => l.kind === 'statutory' || l.kind === 'deduction').map(line),
        employer: lines.filter((l) => l.kind === 'employer').map(line),
        gross: money(n(slip.gross_minor)),
        totalDeductions: money(n(slip.statutory_minor) + n(slip.other_deductions_minor)),
        net: money(n(slip.net_minor)),
        paidOn: payout?.paid_at ? payout.paid_at.toISOString().slice(0, 10) : null,
        provider: slip.provider,
      });
    });
    res.setHeader('content-type', 'application/pdf');
    res.setHeader('content-disposition', `inline; filename="payslip-${id}.pdf"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.send(Buffer.from(bytes));
  }

  // ---------------------------------------------------------------- helpers

  private country(c: string): 'IN' | 'US' {
    if (c !== 'IN' && c !== 'US')
      throw new AppError(409, 'payroll_country', 'Payroll is available for India and the US');
    return c;
  }

  private async loadRun(ctx: RequestContext, trx: TenantTrx, id: string, lock = false) {
    const q = trx.selectFrom('app.payroll_run').selectAll().where('id', '=', id);
    const r = (await (lock ? q.forUpdate() : q).executeTakeFirst()) as RunRow | undefined;
    if (!r || !this.authz.can(ctx, PAY.RUN, runTarget(r.branch_id))) throw notFound('Payroll run');
    return r;
  }

  private runSummary(r: RunRow, branches: { id: string; name: string }[]) {
    return {
      id: r.id,
      period: r.period_start.slice(0, 7),
      branchId: r.branch_id,
      branchName: r.branch_id ? (branches.find((b) => b.id === r.branch_id)?.name ?? null) : null,
      currency: r.currency,
      status: r.status,
      provider: r.provider,
      staffCount: r.staff_count,
      grossMinor: n(r.gross_minor),
      statutoryMinor: n(r.statutory_minor),
      otherDeductionsMinor: n(r.other_deductions_minor),
      netMinor: n(r.net_minor),
      employerMinor: n(r.employer_minor),
      exceptionCount: r.exceptions.length,
      payMode: r.pay_mode,
      computedAt: r.computed_at?.toISOString() ?? null,
      approvedAt: r.approved_at?.toISOString() ?? null,
      paidAt: r.paid_at?.toISOString() ?? null,
    };
  }

  private async payslipList(trx: TenantTrx, staffId: string, includeDrafts: boolean) {
    let q = trx
      .selectFrom('app.payslip')
      .select(['id', 'period_start', 'status', 'currency', 'gross_minor', 'net_minor'])
      .where('staff_id', '=', staffId);
    q = includeDrafts ? q.where('status', '<>', 'void') : q.where('status', '=', 'final');
    const rows = await q.orderBy('period_start', 'desc').limit(36).execute();
    return rows.map((s) => ({
      id: s.id,
      period: s.period_start.slice(0, 7),
      status: s.status,
      currency: s.currency,
      grossMinor: n(s.gross_minor),
      netMinor: n(s.net_minor),
    }));
  }

  /** Staff see their own final payslips; payroll holders see those in their scope. */
  private async visibleSlip(ctx: RequestContext, trx: TenantTrx, id: string) {
    const slip = await trx
      .selectFrom('app.payslip')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!slip) throw notFound('Payslip');
    const staff = (await this.hr
      .staffQuery(trx)
      .where('st.id', '=', slip.staff_id)
      .executeTakeFirstOrThrow()) as StaffRow;
    const target = this.hr.target(staff);
    const manager = this.authz.can(ctx, PAY.MANAGE, target) || this.authz.can(ctx, PAY.RUN, target);
    if (!manager && !(slip.status === 'final' && this.authz.can(ctx, PAY.VIEW, target)))
      throw notFound('Payslip');
    if (slip.status === 'void') throw notFound('Payslip');
    return { slip, staff };
  }

  private async platformAccount(trx: TenantTrx, tenantId: string) {
    if (!(await this.flags.isOn(tenantId, PLATFORM_FLAG)))
      throw new AppError(
        403,
        'platform_mode_off',
        'Platform mode is not enabled for this organisation',
      );
    const a = (await trx
      .selectFrom('app.gateway_account')
      .selectAll()
      .where('mode', '=', 'platform')
      .where('status', '=', 'active')
      .orderBy('created_at')
      .executeTakeFirst()) as GatewayAccountRow | undefined;
    if (!a) throw conflict('no_platform_account', 'No active platform gateway account');
    return a;
  }

  /**
   * Payout rows and their ledger entries (Dr net salaries payable, Cr bank or platform
   * balance). The run's computer is the maker and its approver the checker.
   */
  private async createPayouts(
    ctx: RequestContext,
    trx: TenantTrx,
    r: RunRow,
    slips: readonly { id: string; staff_id: string; branch_id: string; net_minor: string }[],
    profiles: Map<
      string,
      { pay_mode: 'bypass' | 'platform'; payee_name: string; payee_account_enc: string | null }
    >,
    account: GatewayAccountRow | null,
  ) {
    const tenant = requireTenant(ctx);
    const today = this.fees.today(tenant.timezone);
    const now = new Date();
    const period = r.period_start.slice(0, 7);
    const rows = slips.map((s) => {
      const p = profiles.get(s.staff_id)!;
      const platform = p.pay_mode === 'platform';
      return {
        id: randomUUID(),
        tenant_id: tenant.tenantId,
        branch_id: s.branch_id,
        purpose: 'salary' as const,
        payee_name: p.payee_name,
        payee_account: p.payee_account_enc
          ? decryptSecret(this.env.MFA_ENCRYPTION_KEY, p.payee_account_enc)
          : null,
        amount_minor: n(s.net_minor),
        currency: r.currency,
        mode: p.pay_mode,
        status: (platform ? 'processing' : 'paid') as 'processing' | 'paid',
        note: `Salary ${period}`,
        gateway_account_id: platform ? account!.id : null,
        created_by_user_id: r.computed_by_user_id!,
        decided_by_user_id: r.approved_by_user_id!,
        decided_at: now,
        paid_at: platform ? null : now,
        payslip_id: s.id,
      };
    });
    for (let i = 0; i < rows.length; i += 200)
      await trx
        .insertInto('app.payout')
        .values(rows.slice(i, i + 200))
        .execute()
        .catch((e: unknown) => {
          if ((e as { code?: string }).code === '23505')
            throw conflict('already_paying', 'A payout for one of these payslips already exists');
          throw e;
        });
    const entries: EntryInput[] = rows.map((p) => ({
      tenantId: tenant.tenantId,
      branchId: p.branch_id,
      kind: 'payout',
      occurredOn: today,
      memo: `Salary ${period}: ${p.payee_name}`.slice(0, 300),
      sourceType: 'payout',
      sourceId: p.id,
      mode: p.mode,
      // The payout key, so a failed payout's webhook reverses exactly this entry.
      idempotencyKey: `payout:${p.id}`,
      currency: p.currency,
      userId: requireSession(ctx).userId,
      lines: [
        { account: ACCOUNTS.salaryPayable, amountMinor: p.amount_minor },
        {
          account: p.mode === 'platform' ? ACCOUNTS.platformBalance : ACCOUNTS.bank,
          amountMinor: -p.amount_minor,
        },
      ],
    }));
    for (let i = 0; i < entries.length; i += 200)
      await this.ledger.postMany(trx, entries.slice(i, i + 200));
    return {
      count: rows.length,
      platform: rows
        .filter((p) => p.mode === 'platform')
        .map((p) => ({
          id: p.id,
          amount: p.amount_minor,
          currency: p.currency,
          name: p.payee_name,
          account: p.payee_account ?? '',
        })),
    };
  }

  /** Platform payouts go to the gateway after commit; the payout webhooks settle them. */
  private async dispatch(ctx: RequestContext, d: Dispatch, runId: string) {
    const gateway = this.fees.gateway(d.account);
    const creds = this.fees.creds(d.account);
    for (const p of d.payouts) {
      try {
        const res = await gateway.payout(creds, {
          payoutId: p.id,
          amountMinor: p.amount,
          currency: p.currency,
          payeeName: p.name,
          payeeAccount: p.account,
          idempotencyKey: `payout:${p.id}`,
        });
        await this.db.run(ctx, (trx) =>
          trx
            .updateTable('app.payout')
            .set({ gateway_ref: res.ref })
            .where('id', '=', p.id)
            .execute(),
        );
        if (res.status === 'paid')
          await this.events.payoutResultById(d.account, res.ref, p.id, true, null);
        else if (d.account.provider === 'simulated')
          // The simulated gateway reports by webhook, as a real one does.
          await this.events.deliverSimulated(d.account, {
            id: `evt_${randomUUID()}`,
            type: /fail/i.test(p.account) ? 'payout.failed' : 'payout.paid',
            ref: res.ref,
            payoutId: p.id,
            reason: /fail/i.test(p.account) ? 'Beneficiary account rejected' : undefined,
          });
      } catch (e) {
        await this.events.payoutResultById(
          d.account,
          `failed_${p.id}`,
          p.id,
          false,
          (e as Error).message.slice(0, 300),
        );
      }
    }
    void runId;
  }

  private async status(ctx: RequestContext, id: string, payouts: number) {
    const r = await this.db.run(ctx, (trx) =>
      trx
        .selectFrom('app.payroll_run')
        .select('status')
        .where('id', '=', id)
        .executeTakeFirstOrThrow(),
    );
    return { id, status: r.status, payouts };
  }
}

function monthLabel(periodStart: string) {
  const [y, m] = periodStart.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, 1)).toLocaleDateString('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}
