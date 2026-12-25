import { describe, expect, it } from 'vitest';
import {
  accrualLines,
  assemblePayslip,
  calculateAll,
  distanceM,
  employedDays,
  fenceCheck,
  indiaAnnualTax,
  indiaProfile,
  lateMinutes,
  leaveYearStart,
  lopDays,
  monthPeriod,
  monthsRemaining,
  pfWage,
  professionalTax,
  prorate,
  salaryLines,
  SimulatedPayrollProvider,
  simulateIndia,
  simulateUs,
  statusAfterCheckOut,
  taxYearStart,
  usFederalMonthly,
  usProfile,
  workingDays,
  ZERO_YTD,
  type EmployeeInput,
  type SalaryLine,
} from '../src';

const rs = (rupees: number) => Math.round(rupees * 100);
const usd = (dollars: number) => Math.round(dollars * 100);
const line = (code: string, amount: number, over: Partial<SalaryLine> = {}): SalaryLine => ({
  code,
  name: code,
  kind: 'earning',
  amountMinor: amount,
  prorate: true,
  taxable: true,
  ...over,
});
const amount = (lines: { code: string; amountMinor: number }[], code: string) =>
  lines.find((l) => l.code === code)?.amountMinor ?? 0;

describe('periods and days', () => {
  it('knows month lengths, tax years and months left', () => {
    expect(monthPeriod('2026-02-01')).toMatchObject({ end: '2026-02-28', days: 28 });
    expect(monthPeriod('2028-02-01').days).toBe(29);
    expect(taxYearStart('IN', '2027-01-01')).toBe('2026-04-01');
    expect(taxYearStart('IN', '2026-04-01')).toBe('2026-04-01');
    expect(taxYearStart('US', '2026-12-01')).toBe('2026-01-01');
    expect(monthsRemaining('IN', '2026-04-01')).toBe(12);
    expect(monthsRemaining('IN', '2026-12-01')).toBe(4);
    expect(monthsRemaining('IN', '2027-03-01')).toBe(1);
    expect(monthsRemaining('US', '2026-12-01')).toBe(1);
    expect(leaveYearStart('2027-02-10', 4)).toBe('2026-04-01');
    expect(leaveYearStart('2026-12-24', 1)).toBe('2026-01-01');
  });

  it('counts days employed for joiners and leavers', () => {
    expect(employedDays('2026-12-01', '2020-01-01', null)).toBe(31);
    expect(employedDays('2026-12-01', '2026-12-16', null)).toBe(16);
    expect(employedDays('2026-12-01', null, '2026-12-10')).toBe(10);
    expect(employedDays('2026-12-01', '2027-01-05', null)).toBe(0);
  });

  it('counts working days without weekends and holidays', () => {
    // Mon 21 – Sun 27 Dec 2026, Friday 25th a holiday, Mon–Sat working.
    const days = workingDays(
      '2026-12-21',
      '2026-12-27',
      [1, 2, 3, 4, 5, 6],
      new Set(['2026-12-25']),
    );
    expect(days).toEqual(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-26']);
  });

  it('adds up loss of pay in half days', () => {
    expect(
      lopDays({
        absentDays: 2,
        halfDays: 1,
        unpaidLeaveDays: 1,
        lateMarks: 5,
        latesPerHalfDay: 3,
        absentIsLop: true,
      }),
    ).toBe(4);
    expect(
      lopDays({
        absentDays: 2,
        halfDays: 1,
        unpaidLeaveDays: 0,
        lateMarks: 9,
        latesPerHalfDay: 0,
        absentIsLop: false,
      }),
    ).toBe(0);
  });
});

describe('structures and proration', () => {
  it('validates structure lines', () => {
    expect(salaryLines.safeParse([line('BASIC', 1), line('BASIC', 2)]).success).toBe(false);
    expect(salaryLines.safeParse([line('LOAN', 1, { kind: 'deduction' })]).success).toBe(false);
    expect(salaryLines.safeParse([line('BASIC', rs(30000))]).success).toBe(true);
  });

  it('prorates for loss of pay and pays fixed lines in full', () => {
    const p = prorate(
      [
        line('BASIC', rs(31000)),
        line('HRA', rs(15500)),
        line('PHONE', rs(1000), { prorate: false, taxable: false }),
        line('LOAN', rs(2000), { kind: 'deduction' }),
      ],
      '2026-12-01',
      31,
      1,
    );
    expect(p.payableDays).toBe(30);
    expect(amount(p.earnings, 'BASIC')).toBe(rs(30000));
    expect(amount(p.earnings, 'HRA')).toBe(rs(15000));
    expect(amount(p.earnings, 'PHONE')).toBe(rs(1000));
    expect(pfWage(p)).toBe(rs(30000));
    expect(p.otherDeductions).toEqual([{ code: 'LOAN', name: 'LOAN', amountMinor: rs(2000) }]);
  });

  it('pays a mid-month joiner for the days employed', () => {
    const p = prorate([line('BASIC', rs(31000))], '2026-12-01', 16, 0);
    expect(amount(p.earnings, 'BASIC')).toBe(rs(16000));
  });
});

const inEmployee = (
  earnings: [string, number][],
  over: Partial<EmployeeInput> = {},
): EmployeeInput => ({
  ref: 's1',
  earnings: earnings.map(([code, a]) => ({ code, name: code, amountMinor: a, taxable: true })),
  pfWageMinor: earnings.filter(([c]) => c === 'BASIC').reduce((x, [, a]) => x + a, 0),
  profile: indiaProfile.parse({ ptState: 'MH' }),
  ytd: ZERO_YTD,
  ...over,
});

describe('simulated India provider (reference rules)', () => {
  it('PF on the wage ceiling, EPS capped, no ESI above the limit, MH professional tax', () => {
    const r = simulateIndia(
      inEmployee([
        ['BASIC', rs(30000)],
        ['HRA', rs(15000)],
        ['SPECIAL', rs(10000)],
      ]),
      '2026-12-01',
    );
    expect(amount(r.employee, 'PF_EE')).toBe(rs(1800));
    expect(amount(r.employer, 'PF_ER_EPS')).toBe(rs(1250));
    expect(amount(r.employer, 'PF_ER_EPF')).toBe(rs(550));
    expect(amount(r.employee, 'ESI_EE')).toBe(0);
    expect(amount(r.employee, 'PT')).toBe(rs(200));
    // 55,000 a month projects to 5.85 lakh taxable: under the 12 lakh rebate.
    expect(amount(r.employee, 'TDS')).toBe(0);
  });

  it('PF on the full basic when opted in; ESI rounds up at or under 21,000', () => {
    const full = simulateIndia(
      inEmployee([['BASIC', rs(20000)]], {
        profile: indiaProfile.parse({ pfOnFullBasic: true, ptState: 'NONE' }),
      }),
      '2026-12-01',
    );
    expect(amount(full.employee, 'PF_EE')).toBe(rs(2400));
    expect(amount(full.employer, 'PF_ER_EPS')).toBe(rs(1250));
    expect(amount(full.employer, 'PF_ER_EPF')).toBe(rs(1150));
    expect(amount(full.employee, 'ESI_EE')).toBe(rs(150));
    expect(amount(full.employer, 'ESI_ER')).toBe(rs(650));
    const odd = simulateIndia(
      inEmployee([['BASIC', rs(20001)]], { profile: indiaProfile.parse({ pfEnabled: false }) }),
      '2026-12-01',
    );
    expect(amount(odd.employee, 'ESI_EE')).toBe(rs(151)); // 150.0075 rounds up
  });

  it('professional tax slabs and the February amount', () => {
    expect(professionalTax('MH', rs(9000), 12)).toBe(rs(175));
    expect(professionalTax('MH', rs(50000), 2)).toBe(rs(300));
    expect(professionalTax('KA', rs(24000), 2)).toBe(0);
    expect(professionalTax('WB', rs(30000), 2)).toBe(rs(150));
    expect(professionalTax('XX', rs(30000), 2)).toBe(0);
  });

  it('income tax: slabs, the 87A rebate with marginal relief, and cess', () => {
    expect(indiaAnnualTax(rs(1200000))).toBe(0);
    // 12.1 lakh: slab tax 61,500 but never more than the 10,000 over the limit; plus cess.
    expect(indiaAnnualTax(rs(1210000))).toBe(rs(10400));
    // 17.25 lakh: 1,45,000 + 4% cess.
    expect(indiaAnnualTax(rs(1725000))).toBe(rs(150800));
  });

  it('TDS spreads the yearly tax over the months left, net of tax already deducted', () => {
    const april = simulateIndia(inEmployee([['BASIC', rs(150000)]]), '2026-04-01');
    expect(amount(april.employee, 'TDS')).toBe(rs(12567));
    const december = simulateIndia(
      inEmployee([['BASIC', rs(150000)]], {
        ytd: {
          taxableMinor: rs(1200000),
          taxMinor: rs(100536),
          ssWagesMinor: 0,
          medicareWagesMinor: 0,
        },
      }),
      '2026-12-01',
    );
    expect(amount(december.employee, 'TDS')).toBe(rs(12566));
    expect(december.period).toMatchObject({ taxableMinor: rs(150000), taxMinor: rs(12566) });
  });

  it('without a PAN, at least 20% when tax is due', () => {
    const r = simulateIndia(
      inEmployee([['BASIC', rs(150000)]], {
        profile: indiaProfile.parse({ panProvided: false, pfEnabled: false }),
      }),
      '2026-04-01',
    );
    expect(amount(r.employee, 'TDS')).toBe(rs(30000));
  });
});

describe('simulated US provider (reference rules)', () => {
  const us = (taxable: number, over: Partial<EmployeeInput> = {}): EmployeeInput => ({
    ref: 'u1',
    earnings: [{ code: 'SALARY', name: 'Salary', amountMinor: taxable, taxable: true }],
    pfWageMinor: 0,
    profile: usProfile.parse({}),
    ytd: ZERO_YTD,
    ...over,
  });

  it('federal withholding by the annualised method', () => {
    // 72,000 - 16,100 = 55,900: 1,240 + 4,560 + 1,210 = 7,010 a year.
    expect(usFederalMonthly(usd(6000), usProfile.parse({}))).toBe(usd(584.17));
    expect(
      usFederalMonthly(
        usd(6000),
        usProfile.parse({ dependentsMinor: usd(2000), extraWithholdingMinor: usd(50) }),
      ),
    ).toBe(usd(584.17 - 166.67 + 50));
  });

  it('FICA, the wage base, additional Medicare, and no tax in Texas', () => {
    const r = simulateUs(us(usd(6000)));
    expect(amount(r.employee, 'SS_EE')).toBe(usd(372));
    expect(amount(r.employee, 'MED_EE')).toBe(usd(87));
    expect(amount(r.employer, 'SS_ER')).toBe(usd(372));
    expect(amount(r.employee, 'SIT')).toBe(0);
    const capped = simulateUs(
      us(usd(6000), {
        ytd: { ...ZERO_YTD, ssWagesMinor: usd(182000), medicareWagesMinor: usd(198000) },
      }),
    );
    expect(amount(capped.employee, 'SS_EE')).toBe(usd(155));
    expect(amount(capped.employee, 'MED_ADD')).toBe(usd(36));
    const ca = simulateUs(us(usd(6000), { profile: usProfile.parse({ workState: 'CA' }) }));
    expect(amount(ca.employee, 'SIT')).toBe(usd(240));
    expect(ca.notes).toHaveLength(1);
  });
});

describe('payslips and the accrual', () => {
  it('statutory lines are taken as returned and totals are sums', async () => {
    const p = prorate(
      [
        line('BASIC', rs(30000)),
        line('HRA', rs(15000)),
        line('LOAN', rs(1000), { kind: 'deduction' }),
      ],
      '2026-12-01',
      31,
      0,
    );
    const r = simulateIndia(
      inEmployee(p.earnings.map((e) => [e.code, e.amountMinor])),
      '2026-12-01',
    );
    const s = assemblePayslip(p, r);
    expect(s.grossMinor).toBe(rs(45000));
    expect(s.statutoryMinor).toBe(rs(1800 + 200));
    expect(s.otherDeductionsMinor).toBe(rs(1000));
    expect(s.netMinor).toBe(rs(45000 - 2000 - 1000));
    expect(s.employerMinor).toBe(rs(1800));
    expect(() =>
      assemblePayslip(p, { ...r, employee: [{ code: 'X', label: 'X', amountMinor: -1 }] }),
    ).toThrow(/invalid amount/);

    const acc = accrualLines([s, s]);
    expect(acc.gross + acc.employer).toBe(
      acc.net + acc.other + acc.statutory.reduce((a, x) => a + x.amountMinor, 0),
    );
    expect(acc.statutory.find((x) => x.code === 'PF')).toMatchObject({
      label: 'Provident fund',
      amountMinor: 2 * rs(3600),
    });
  });

  it('calls the provider in batches and insists on one answer per employee', async () => {
    const provider = new SimulatedPayrollProvider();
    const employees = Array.from({ length: 250 }, (_, i) => ({
      ...inEmployee([['BASIC', rs(20000)]]),
      ref: `s${i}`,
    }));
    const res = await calculateAll(provider, {
      country: 'IN',
      periodStart: '2026-12-01',
      currency: 'INR',
      employees,
    });
    expect(provider.calls).toBe(3);
    expect(res.size).toBe(250);
    const liar = {
      ...provider,
      batchSize: 100,
      calculate: async () => [],
    };
    await expect(
      calculateAll(liar, { country: 'IN', periodStart: '2026-12-01', currency: 'INR', employees }),
    ).rejects.toThrow(/did not answer/);
  });
});

describe('check-in', () => {
  it('measures distance and allows for accuracy up to 50 m', () => {
    // About 111 m per 0.001 degree of latitude.
    expect(distanceM(19, 72.8, 19.001, 72.8)).toBeCloseTo(111.2, 0);
    const fence = { latitude: 19, longitude: 72.8, radiusM: 100 };
    expect(fenceCheck(fence, { latitude: 19.001, longitude: 72.8, accuracyM: 20 }).inside).toBe(
      true,
    );
    expect(fenceCheck(fence, { latitude: 19.001, longitude: 72.8, accuracyM: 5 }).inside).toBe(
      false,
    );
    expect(fenceCheck(fence, { latitude: 19.002, longitude: 72.8, accuracyM: 500 }).inside).toBe(
      false,
    );
    expect(fenceCheck(fence, null)).toEqual({ inside: false, distanceM: null });
  });

  it('marks late after the grace period and half days by minutes worked', () => {
    const shift = { startsAt: '09:00:00', graceMinutes: 10, fullDayMinutes: 360 };
    expect(lateMinutes(shift, 9 * 60 + 10)).toBe(0);
    expect(lateMinutes(shift, 9 * 60 + 25)).toBe(25);
    expect(lateMinutes(null, 11 * 60)).toBe(0);
    expect(statusAfterCheckOut(shift, 'late', 200)).toBe('half_day');
    expect(statusAfterCheckOut(shift, 'late', 400)).toBe('late');
  });
});
