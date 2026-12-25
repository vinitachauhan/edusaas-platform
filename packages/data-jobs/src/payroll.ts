import { type Insertable, type Kysely, sql } from 'kysely';
import { type PayslipTable, type RegionDatabase, withTenant } from '@edusaas/db';
import {
  assemblePayslip,
  calculateAll,
  type Country,
  type EmployeeInput,
  employedDays,
  lopDays,
  monthPeriod,
  pfWage,
  profileFor,
  prorate,
  type ProviderFor,
  salaryLines,
  taxYearStart,
  type Ytd,
} from '@edusaas/payroll';
import type { Trx } from './export';

export interface PayrollJobParams {
  runId: string;
}

export interface PayrollException {
  staffId: string;
  name: string;
  reason:
    | 'no_structure'
    | 'invalid_structure'
    | 'currency_mismatch'
    | 'no_pay_profile'
    | 'invalid_profile'
    | 'negative_net'
    | 'already_paid'
    | 'not_employed';
  detail?: string;
}

const system = <T>(db: Kysely<RegionDatabase>, tenantId: string, fn: (trx: Trx) => Promise<T>) =>
  withTenant(db, { tenantId, actorType: 'system' }, fn);

const num = (v: string | number | null | undefined) =>
  v === null || v === undefined ? 0 : Number(v);

/**
 * The `payroll_compute` job (ADR 0013 §4): every staff member in the run's scope, from
 * set-based loads; statutory figures from the provider in batches; draft payslips
 * written in one transaction, replacing earlier drafts of the run.
 */
export async function computePayroll(
  db: Kysely<RegionDatabase>,
  tenantId: string,
  jobId: string,
  p: PayrollJobParams,
  providerFor: ProviderFor,
) {
  const started = Date.now();
  const loaded = await system(db, tenantId, async (trx) => {
    const run = await trx
      .selectFrom('app.payroll_run')
      .selectAll()
      .where('id', '=', p.runId)
      .executeTakeFirst();
    if (!run || run.status !== 'computing' || run.job_id !== jobId) return null;
    const tenant = await trx
      .selectFrom('app.tenant')
      .select(['country', 'currency'])
      .executeTakeFirstOrThrow();
    const settings = await trx.selectFrom('app.hr_setting').selectAll().executeTakeFirst();
    const period = monthPeriod(run.period_start);
    let staffQ = trx
      .selectFrom('app.staff')
      .select(['id', 'full_name', 'branch_id', 'joined_on', 'left_on', 'status'])
      .where((eb) => eb.or([eb('joined_on', 'is', null), eb('joined_on', '<=', period.end)]))
      .where((eb) =>
        eb.or([
          eb('status', '=', 'active'),
          eb.and([eb('left_on', 'is not', null), eb('left_on', '>=', period.start)]),
        ]),
      );
    if (run.branch_id) staffQ = staffQ.where('branch_id', '=', run.branch_id);
    const staff = await staffQ.orderBy('full_name').execute();
    const ids = staff.map((s) => s.id);
    if (!ids.length) return { run, tenant, settings, period, staff, maps: null };

    const structures = await trx
      .selectFrom('app.salary_structure')
      .select(['staff_id', 'currency', 'lines', 'effective_from'])
      .distinctOn('staff_id')
      .where('staff_id', 'in', ids)
      .where('effective_from', '<=', period.end)
      .orderBy('staff_id')
      .orderBy('effective_from', 'desc')
      .execute();
    const profiles = await trx
      .selectFrom('app.pay_profile')
      .select(['staff_id', 'country', 'statutory'])
      .where('staff_id', 'in', ids)
      .execute();
    const marks = await trx
      .selectFrom('app.staff_attendance')
      .select([
        'staff_id',
        sql<string>`count(*) filter (where status = 'absent')`.as('absent'),
        sql<string>`count(*) filter (where status = 'half_day')`.as('half'),
        sql<string>`count(*) filter (where status = 'late')`.as('late'),
      ])
      .where('staff_id', 'in', ids)
      .where('on_date', '>=', period.start)
      .where('on_date', '<=', period.end)
      .groupBy('staff_id')
      .execute();
    // Unpaid leave: the on-leave days of the month, from the register the approval wrote.
    const unpaid = await trx
      .selectFrom('app.staff_attendance as a')
      .innerJoin('app.leave_request as r', 'r.id', 'a.leave_request_id')
      .innerJoin('app.leave_type as t', 't.id', 'r.leave_type_id')
      .select(['a.staff_id', sql<string>`sum(case when r.half_day then 0.5 else 1 end)`.as('days')])
      .where('a.staff_id', 'in', ids)
      .where('a.status', '=', 'on_leave')
      .where('t.paid', '=', false)
      .where('a.on_date', '>=', period.start)
      .where('a.on_date', '<=', period.end)
      .groupBy('a.staff_id')
      .execute();
    // Year to date: what final payslips of the same tax year gave the provider.
    const ytdRows = await trx
      .selectFrom('app.payslip')
      .select([
        'staff_id',
        sql<string>`sum((statutory->'period'->>'taxableMinor')::bigint)`.as('taxable'),
        sql<string>`sum((statutory->'period'->>'taxMinor')::bigint)`.as('tax'),
        sql<string>`sum((statutory->'period'->>'ssWagesMinor')::bigint)`.as('ss'),
        sql<string>`sum((statutory->'period'->>'medicareWagesMinor')::bigint)`.as('medicare'),
      ])
      .where('staff_id', 'in', ids)
      .where('status', '=', 'final')
      .where('period_start', '>=', taxYearStart(tenant.country as Country, run.period_start))
      .where('period_start', '<', run.period_start)
      .groupBy('staff_id')
      .execute();
    // Someone already in another live run for this month is not paid twice.
    const elsewhere = await trx
      .selectFrom('app.payslip')
      .select('staff_id')
      .where('staff_id', 'in', ids)
      .where('period_start', '=', run.period_start)
      .where('status', '<>', 'void')
      .where('run_id', '<>', run.id)
      .execute();
    return {
      run,
      tenant,
      settings,
      period,
      staff,
      maps: {
        structures: new Map(structures.map((s) => [s.staff_id, s])),
        profiles: new Map(profiles.map((x) => [x.staff_id, x])),
        marks: new Map(marks.map((m) => [m.staff_id, m])),
        unpaid: new Map(unpaid.map((u) => [u.staff_id, num(u.days)])),
        ytd: new Map(
          ytdRows.map((y): [string, Ytd] => [
            y.staff_id,
            {
              taxableMinor: num(y.taxable),
              taxMinor: num(y.tax),
              ssWagesMinor: num(y.ss),
              medicareWagesMinor: num(y.medicare),
            },
          ]),
        ),
        elsewhere: new Set(elsewhere.map((e) => e.staff_id)),
      },
    };
  });
  if (!loaded) return { skipped: true, reason: 'superseded' };
  const { run, tenant, settings, staff, maps } = loaded;
  const country = tenant.country as Country;
  const provider = providerFor(country);

  const exceptions: PayrollException[] = [];
  const prepared: {
    staff: (typeof staff)[number];
    proration: ReturnType<typeof prorate>;
    input: EmployeeInput;
  }[] = [];
  for (const s of staff) {
    const ex = (reason: PayrollException['reason'], detail?: string) =>
      exceptions.push({ staffId: s.id, name: s.full_name, reason, ...(detail ? { detail } : {}) });
    if (!maps) break;
    if (maps.elsewhere.has(s.id)) {
      ex('already_paid');
      continue;
    }
    const days = employedDays(run.period_start, s.joined_on, s.left_on);
    if (days <= 0) {
      ex('not_employed');
      continue;
    }
    const st = maps.structures.get(s.id);
    if (!st) {
      ex('no_structure');
      continue;
    }
    if (st.currency !== run.currency) {
      ex('currency_mismatch', `${st.currency} structure, ${run.currency} payroll`);
      continue;
    }
    const lines = salaryLines.safeParse(st.lines);
    if (!lines.success) {
      ex('invalid_structure');
      continue;
    }
    const prof = maps.profiles.get(s.id);
    if (!prof) {
      ex('no_pay_profile');
      continue;
    }
    const profile = profileFor(country).safeParse(prof.statutory);
    if (!profile.success || prof.country !== country) {
      ex('invalid_profile');
      continue;
    }
    const m = maps.marks.get(s.id);
    const lop = lopDays({
      absentDays: num(m?.absent),
      halfDays: num(m?.half),
      lateMarks: num(m?.late),
      unpaidLeaveDays: maps.unpaid.get(s.id) ?? 0,
      latesPerHalfDay: settings?.lates_per_half_day ?? 0,
      absentIsLop: settings?.absent_is_lop ?? true,
    });
    const proration = prorate(lines.data, run.period_start, days, lop);
    prepared.push({
      staff: s,
      proration,
      input: {
        ref: s.id,
        earnings: proration.earnings.map((e) => ({
          code: e.code,
          name: e.name,
          amountMinor: e.amountMinor,
          taxable: e.taxable,
        })),
        pfWageMinor: pfWage(proration),
        profile: profile.data,
        ytd: maps.ytd.get(s.id) ?? {
          taxableMinor: 0,
          taxMinor: 0,
          ssWagesMinor: 0,
          medicareWagesMinor: 0,
        },
      },
    });
  }

  const results = prepared.length
    ? await calculateAll(provider, {
        country,
        periodStart: run.period_start,
        currency: run.currency,
        employees: prepared.map((x) => x.input),
      })
    : new Map();

  const rows: Insertable<PayslipTable>[] = [];
  const totals = { gross: 0, statutory: 0, other: 0, net: 0, employer: 0 };
  for (const x of prepared) {
    const r = results.get(x.staff.id)!;
    const slip = assemblePayslip(x.proration, r);
    if (slip.netMinor < 0) {
      exceptions.push({ staffId: x.staff.id, name: x.staff.full_name, reason: 'negative_net' });
      continue;
    }
    totals.gross += slip.grossMinor;
    totals.statutory += slip.statutoryMinor;
    totals.other += slip.otherDeductionsMinor;
    totals.net += slip.netMinor;
    totals.employer += slip.employerMinor;
    rows.push({
      tenant_id: tenantId,
      run_id: run.id,
      staff_id: x.staff.id,
      branch_id: x.staff.branch_id,
      period_start: run.period_start,
      currency: run.currency,
      days_in_period: x.proration.daysInPeriod,
      days_employed: x.proration.daysEmployed,
      lop_days: x.proration.lopDays,
      payable_days: x.proration.payableDays,
      lines: JSON.stringify(slip.lines),
      // Exactly what the provider returned for this person.
      statutory: JSON.stringify({
        employee: r.employee,
        employer: r.employer,
        period: r.period,
        notes: r.notes,
      }),
      gross_minor: slip.grossMinor,
      statutory_minor: slip.statutoryMinor,
      other_deductions_minor: slip.otherDeductionsMinor,
      net_minor: slip.netMinor,
      employer_minor: slip.employerMinor,
      provider: provider.name,
      provider_ref: r.providerRef,
    });
  }

  const written = await system(db, tenantId, async (trx) => {
    const still = await trx
      .selectFrom('app.payroll_run')
      .select(['status', 'job_id'])
      .where('id', '=', run.id)
      .forUpdate()
      .executeTakeFirst();
    if (!still || still.status !== 'computing' || still.job_id !== jobId) return false;
    await trx
      .deleteFrom('app.payslip')
      .where('run_id', '=', run.id)
      .where('status', '=', 'draft')
      .execute();
    for (let i = 0; i < rows.length; i += 200)
      await trx
        .insertInto('app.payslip')
        .values(rows.slice(i, i + 200))
        .execute();
    await trx
      .updateTable('app.payroll_run')
      .set({
        status: 'computed',
        provider: provider.name,
        staff_count: rows.length,
        gross_minor: totals.gross,
        statutory_minor: totals.statutory,
        other_deductions_minor: totals.other,
        net_minor: totals.net,
        employer_minor: totals.employer,
        exceptions: JSON.stringify(exceptions),
        error: null,
        computed_at: new Date(),
        updated_at: new Date(),
      })
      .where('id', '=', run.id)
      .execute();
    return true;
  });
  if (!written) return { skipped: true, reason: 'superseded' };
  return {
    runId: run.id,
    payslips: rows.length,
    exceptions: exceptions.length,
    providerCalls: Math.ceil(prepared.length / provider.batchSize),
    ms: Date.now() - started,
  };
}

/** A computation that failed for good puts the run back to draft with the reason. */
export async function releasePayrollRun(
  db: Kysely<RegionDatabase>,
  tenantId: string,
  jobId: string,
  p: PayrollJobParams,
  error: string,
) {
  await system(db, tenantId, (trx) =>
    trx
      .updateTable('app.payroll_run')
      .set({ status: 'draft', error: error.slice(0, 1000), updated_at: new Date() })
      .where('id', '=', p.runId)
      .where('status', '=', 'computing')
      .where('job_id', '=', jobId)
      .execute(),
  );
}
