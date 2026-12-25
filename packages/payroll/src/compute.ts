import type { Country, EmployeeResult, PayslipLine, SalaryLine } from './types';

const pad = (n: number) => String(n).padStart(2, '0');
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
const parts = (date: string) => date.split('-').map(Number) as [number, number, number];

/** A calendar month: first and last day, and its length. */
export function monthPeriod(periodStart: string) {
  const [y, m] = parts(periodStart);
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: iso(y, m, 1), end: iso(y, m, days), days, year: y, month: m };
}

/** "2026-12" → "2026-12-01"; null if malformed. */
export function periodFromMonth(month: string): string | null {
  const m = /^(\d{4})-(\d{2})$/.exec(month);
  if (!m) return null;
  const mm = Number(m[2]);
  return mm >= 1 && mm <= 12 ? `${m[1]}-${m[2]}-01` : null;
}

/** First day of the tax year containing the month: April in India, January in the US. */
export function taxYearStart(country: Country, periodStart: string): string {
  const [y, m] = parts(periodStart);
  if (country === 'US') return iso(y, 1, 1);
  return m >= 4 ? iso(y, 4, 1) : iso(y - 1, 4, 1);
}

/** Months left in the tax year, this one included (12 in April or January, 1 at the end). */
export function monthsRemaining(country: Country, periodStart: string): number {
  const [, m] = parts(periodStart);
  if (country === 'US') return 13 - m;
  return m >= 4 ? 16 - m : 4 - m;
}

/** First day of the leave year containing a date, for a start month (1–12). */
export function leaveYearStart(date: string, startMonth: number): string {
  const [y, m] = parts(date);
  return m >= startMonth ? iso(y, startMonth, 1) : iso(y - 1, startMonth, 1);
}

/** Days of the month on which the person was employed (joining and leaving included). */
export function employedDays(periodStart: string, joinedOn: string | null, leftOn: string | null) {
  const p = monthPeriod(periodStart);
  const from = joinedOn && joinedOn > p.start ? joinedOn : p.start;
  const to = leftOn && leftOn < p.end ? leftOn : p.end;
  if (to < from) return 0;
  return parts(to)[2] - parts(from)[2] + 1;
}

/** Every date from `from` to `to`, inclusive. */
export function datesBetween(from: string, to: string): string[] {
  const out: string[] = [];
  const d = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (d <= end && out.length < 400) {
    out.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

/** ISO weekday, 1 = Monday. */
export const weekdayOf = (date: string) => {
  const w = new Date(`${date}T00:00:00Z`).getUTCDay();
  return w === 0 ? 7 : w;
};

/**
 * Working days in a range: the branch's working weekdays, minus holidays (ADR 0013 §2).
 * `holidays` holds the dates already expanded.
 */
export function workingDays(
  from: string,
  to: string,
  workingWeekdays: readonly number[],
  holidays: ReadonlySet<string>,
): string[] {
  return datesBetween(from, to).filter(
    (d) => workingWeekdays.includes(weekdayOf(d)) && !holidays.has(d),
  );
}

export interface LopInput {
  absentDays: number;
  halfDays: number;
  unpaidLeaveDays: number;
  lateMarks: number;
  /** Late marks that cost half a day of pay; 0 = never. */
  latesPerHalfDay: number;
  absentIsLop: boolean;
}

/** Loss-of-pay days for the month (ADR 0013 §4), in halves. */
export function lopDays(i: LopInput): number {
  const lates = i.latesPerHalfDay > 0 ? Math.floor(i.lateMarks / i.latesPerHalfDay) * 0.5 : 0;
  const absent = i.absentIsLop ? i.absentDays + i.halfDays * 0.5 : 0;
  return Math.round((absent + i.unpaidLeaveDays + lates) * 2) / 2;
}

/** Half-up rounding to the minor unit, safe for the amounts payroll handles. */
const round = (x: number) => Math.round(x + Number.EPSILON * Math.sign(x));

export interface Proration {
  daysInPeriod: number;
  daysEmployed: number;
  lopDays: number;
  payableDays: number;
  earnings: {
    code: string;
    name: string;
    amountMinor: number;
    fullMinor: number;
    taxable: boolean;
  }[];
  otherDeductions: { code: string; name: string; amountMinor: number }[];
}

/**
 * Applies employment days and loss of pay to a structure. Prorated earnings are paid for
 * payable days out of the days in the month; the rest are paid in full when the person
 * was employed at all. Structure deductions are fixed.
 */
export function prorate(
  lines: readonly SalaryLine[],
  periodStart: string,
  daysEmployed: number,
  lop: number,
): Proration {
  const { days } = monthPeriod(periodStart);
  const payable = Math.max(0, Math.min(daysEmployed, daysEmployed - lop));
  const earned = lines
    .filter((l) => l.kind === 'earning')
    .map((l) => ({
      code: l.code,
      name: l.name,
      fullMinor: l.amountMinor,
      amountMinor: l.prorate
        ? round((l.amountMinor * payable) / days)
        : daysEmployed > 0
          ? l.amountMinor
          : 0,
      taxable: l.taxable,
    }));
  return {
    daysInPeriod: days,
    daysEmployed,
    lopDays: Math.min(lop, daysEmployed),
    payableDays: payable,
    earnings: earned,
    otherDeductions: lines
      .filter((l) => l.kind === 'deduction')
      .map((l) => ({
        code: l.code,
        name: l.name,
        amountMinor: daysEmployed > 0 ? l.amountMinor : 0,
      })),
  };
}

/** India's PF wage: the earned basic and dearness allowance. */
export const pfWage = (p: Proration) =>
  p.earnings
    .filter((e) => e.code === 'BASIC' || e.code === 'DA')
    .reduce((a, e) => a + e.amountMinor, 0);

export interface PayslipFigures {
  lines: PayslipLine[];
  grossMinor: number;
  statutoryMinor: number;
  otherDeductionsMinor: number;
  netMinor: number;
  employerMinor: number;
}

const sum = (xs: readonly { amountMinor: number }[]) => xs.reduce((a, x) => a + x.amountMinor, 0);

/**
 * The payslip: earnings and structure deductions from the proration, statutory lines
 * exactly as the provider returned them. Every total is a sum of lines.
 */
export function assemblePayslip(p: Proration, r: EmployeeResult): PayslipFigures {
  for (const l of [...r.employee, ...r.employer])
    if (!Number.isSafeInteger(l.amountMinor) || l.amountMinor < 0)
      throw new Error(`Provider returned an invalid amount for ${l.code}`);
  const lines: PayslipLine[] = [
    ...p.earnings.map((e) => ({
      code: e.code,
      name: e.name,
      kind: 'earning' as const,
      amountMinor: e.amountMinor,
      fullMinor: e.fullMinor,
    })),
    ...r.employee.map((s) => ({
      code: s.code,
      name: s.label,
      kind: 'statutory' as const,
      amountMinor: s.amountMinor,
    })),
    ...p.otherDeductions.map((d) => ({
      code: d.code,
      name: d.name,
      kind: 'deduction' as const,
      amountMinor: d.amountMinor,
    })),
    ...r.employer.map((s) => ({
      code: s.code,
      name: s.label,
      kind: 'employer' as const,
      amountMinor: s.amountMinor,
    })),
  ];
  const grossMinor = sum(p.earnings);
  const statutoryMinor = sum(r.employee);
  const otherDeductionsMinor = sum(p.otherDeductions);
  return {
    lines,
    grossMinor,
    statutoryMinor,
    otherDeductionsMinor,
    netMinor: grossMinor - statutoryMinor - otherDeductionsMinor,
    employerMinor: sum(r.employer),
  };
}

/**
 * The run's accrual (ADR 0013 §4): expense for gross and employer contributions against
 * net pay, statutory payables per code, and other deductions. Balanced by construction.
 */
export function accrualLines(
  slips: readonly { lines: readonly PayslipLine[]; netMinor: number }[],
) {
  let gross = 0;
  let employer = 0;
  let net = 0;
  let other = 0;
  const statutory = new Map<string, { label: string; amountMinor: number }>();
  for (const s of slips) {
    net += s.netMinor;
    for (const l of s.lines) {
      if (l.kind === 'earning') gross += l.amountMinor;
      else if (l.kind === 'deduction') other += l.amountMinor;
      else {
        if (l.kind === 'employer') employer += l.amountMinor;
        // Employee and employer shares of one scheme (PF, ESI, Social Security) share a payable.
        const key = l.code.replace(/_(EE|ER|ER_EPF|ER_EPS)$/, '');
        const cur = statutory.get(key) ?? {
          label: l.name.replace(/ \((employee|employer)[^)]*\)$/i, ''),
          amountMinor: 0,
        };
        cur.amountMinor += l.amountMinor;
        statutory.set(key, cur);
      }
    }
  }
  return {
    gross,
    employer,
    net,
    other,
    statutory: [...statutory.entries()].map(([code, v]) => ({ code, ...v })),
  };
}
