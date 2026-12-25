import { z } from 'zod';

/** Payroll countries (ADR 0013 §5): each has its own statutory provider. */
export type Country = 'IN' | 'US';

const code = z.string().regex(/^[A-Z][A-Z0-9_]{0,15}$/);
const minor = z.number().int().min(0).max(1_000_000_000_00);

/** One monthly line of a salary structure. Amounts are minor units (paise, cents). */
export const salaryLine = z.object({
  code,
  name: z.string().trim().min(1).max(80),
  kind: z.enum(['earning', 'deduction']),
  amountMinor: minor,
  /** Reduced for loss-of-pay days (basic, allowances); not for fixed reimbursements. */
  prorate: z.boolean().default(true),
  /** Counts as taxable income (earnings only). */
  taxable: z.boolean().default(true),
});
export type SalaryLine = z.infer<typeof salaryLine>;

export const salaryLines = z
  .array(salaryLine)
  .min(1)
  .max(40)
  .refine((ls) => new Set(ls.map((l) => l.code)).size === ls.length, 'Line codes must be unique')
  .refine((ls) => ls.some((l) => l.kind === 'earning'), 'A structure needs at least one earning');

/** Codes whose earned amount is the PF wage in India (basic plus dearness allowance). */
export const PF_WAGE_CODES = ['BASIC', 'DA'] as const;

export const PT_STATES = ['MH', 'KA', 'WB', 'TS', 'GJ', 'NONE'] as const;

/** India: what the statutory provider needs. PAN and Aadhaar numbers are not stored. */
export const indiaProfile = z.object({
  pfEnabled: z.boolean().default(true),
  /** PF on the whole basic rather than the wage ceiling (an opt-in). */
  pfOnFullBasic: z.boolean().default(false),
  esiEnabled: z.boolean().default(true),
  /** Professional-tax state; others are passed to the provider as given. */
  ptState: z.string().trim().toUpperCase().min(2).max(4).default('NONE'),
  taxRegime: z.enum(['new', 'old']).default('new'),
  panProvided: z.boolean().default(true),
});
export type IndiaProfile = z.infer<typeof indiaProfile>;

/** US: the 2020+ Form W-4 fields and the work state. No SSN is stored. */
export const usProfile = z.object({
  filingStatus: z.enum(['single', 'married_joint', 'head_of_household']).default('single'),
  multipleJobs: z.boolean().default(false),
  /** Step 3: dependents credit, yearly. */
  dependentsMinor: minor.default(0),
  /** Step 4(a) other income, 4(b) deductions, yearly; 4(c) extra withholding per month. */
  otherIncomeMinor: minor.default(0),
  deductionsMinor: minor.default(0),
  extraWithholdingMinor: minor.default(0),
  workState: z.string().trim().toUpperCase().length(2).default('TX'),
});
export type UsProfile = z.infer<typeof usProfile>;

export const profileFor = (country: Country) => (country === 'IN' ? indiaProfile : usProfile);

/** A statutory amount as the provider returned it. */
export interface StatLine {
  code: string;
  label: string;
  amountMinor: number;
}

/** Year-to-date figures the provider needs (and returns for this period). */
export interface Ytd {
  taxableMinor: number;
  taxMinor: number;
  /** US: Social Security and Medicare wages so far this year. */
  ssWagesMinor: number;
  medicareWagesMinor: number;
}

export const ZERO_YTD: Ytd = {
  taxableMinor: 0,
  taxMinor: 0,
  ssWagesMinor: 0,
  medicareWagesMinor: 0,
};

/** One employee's month, as sent to the provider. */
export interface EmployeeInput {
  /** Our staff id; the provider echoes it back. */
  ref: string;
  /** Earnings after loss-of-pay proration. */
  earnings: { code: string; name: string; amountMinor: number; taxable: boolean }[];
  /** India: earned basic + DA (the PF wage). */
  pfWageMinor: number;
  profile: IndiaProfile | UsProfile;
  /** Totals from earlier months of the same tax year. */
  ytd: Ytd;
}

export interface EmployeeResult {
  ref: string;
  /** Withheld from the employee: reduces net pay. */
  employee: StatLine[];
  /** Paid by the organisation on top of gross. */
  employer: StatLine[];
  /** This month's figures to add to the year to date. */
  period: Ytd;
  providerRef: string | null;
  notes: string[];
}

export interface CalculateRequest {
  country: Country;
  /** First day of the month, YYYY-MM-01. */
  periodStart: string;
  currency: string;
  employees: EmployeeInput[];
}

/**
 * A statutory payroll provider (ADR 0013 §5): the Indian payroll-compliance provider or
 * the US payroll-tax provider. The platform stores what it returns, unchanged.
 */
export interface PayrollProvider {
  readonly name: string;
  readonly countries: readonly Country[];
  /** Largest batch per call. */
  readonly batchSize: number;
  calculate(req: CalculateRequest): Promise<EmployeeResult[]>;
}

/** A line of a payslip, in display order. */
export interface PayslipLine {
  code: string;
  name: string;
  kind: 'earning' | 'deduction' | 'statutory' | 'employer';
  amountMinor: number;
  /** Earnings: the monthly amount before loss-of-pay proration. */
  fullMinor?: number;
}
