import type { EmployeeInput, EmployeeResult, StatLine, UsProfile } from './types';

type Brackets = [number, number][];

/**
 * Reference rules for the US (ADR 0013 §5), in cents. NOT FILING-GRADE: dated reference
 * data for development and tests. Real withholding comes from the payroll-tax provider
 * (Publication 15-T tables, every state's rules, local taxes, FUTA and SUTA).
 */
export const US_RULES = {
  label: 'Reference rules: tax year 2026 brackets and wage base; flat illustrative state rate',
  socialSecurity: { rate: 0.062, wageBase: 184_500_00 },
  medicare: { rate: 0.0145, additionalRate: 0.009, additionalOver: 200_000_00 },
  standardDeduction: {
    single: 16_100_00,
    married_joint: 32_200_00,
    head_of_household: 24_150_00,
  },
  /** Upper bound of each bracket and its rate. */
  brackets: {
    single: [
      [12_400_00, 0.1],
      [50_400_00, 0.12],
      [105_700_00, 0.22],
      [201_775_00, 0.24],
      [256_225_00, 0.32],
      [640_600_00, 0.35],
      [Infinity, 0.37],
    ] as Brackets,
    married_joint: [
      [24_800_00, 0.1],
      [100_800_00, 0.12],
      [211_400_00, 0.22],
      [403_550_00, 0.24],
      [512_450_00, 0.32],
      [768_700_00, 0.35],
      [Infinity, 0.37],
    ] as Brackets,
    head_of_household: [
      [17_700_00, 0.1],
      [67_450_00, 0.12],
      [105_700_00, 0.22],
      [201_750_00, 0.24],
      [256_200_00, 0.32],
      [640_600_00, 0.35],
      [Infinity, 0.37],
    ] as Brackets,
  },
  noIncomeTaxStates: ['AK', 'FL', 'NV', 'NH', 'SD', 'TN', 'TX', 'WA', 'WY'],
  /** Illustrative only: every real state has its own rules. */
  flatStateRate: 0.04,
} as const;

const cents = (x: number) => Math.round(x);

function bracketTax(income: number, brackets: Brackets, scale = 1): number {
  let tax = 0;
  let lower = 0;
  for (const [upperRaw, rate] of brackets) {
    const upper = upperRaw * scale;
    if (income > lower) tax += (Math.min(income, upper) - lower) * rate;
    lower = upper;
  }
  return tax;
}

/**
 * Federal income tax for the month by the annualised percentage method with a 2020+
 * W-4: the Step 2 box halves the standard deduction and the brackets.
 */
export function usFederalMonthly(taxableMonth: number, p: UsProfile): number {
  const half = p.multipleJobs ? 0.5 : 1;
  const annual =
    taxableMonth * 12 +
    p.otherIncomeMinor -
    p.deductionsMinor -
    US_RULES.standardDeduction[p.filingStatus] * half;
  const tax = Math.max(
    0,
    bracketTax(Math.max(0, annual), US_RULES.brackets[p.filingStatus], half) - p.dependentsMinor,
  );
  return cents(tax / 12) + p.extraWithholdingMinor;
}

export function simulateUs(e: EmployeeInput): EmployeeResult {
  const p = e.profile as UsProfile;
  const gross = e.earnings.reduce((a, x) => a + x.amountMinor, 0);
  const taxable = e.earnings.filter((x) => x.taxable).reduce((a, x) => a + x.amountMinor, 0);
  const employee: StatLine[] = [];
  const employer: StatLine[] = [];
  const add = (to: StatLine[], code: string, label: string, amountMinor: number) => {
    if (amountMinor > 0) to.push({ code, label, amountMinor });
  };
  const ss = US_RULES.socialSecurity;
  const ssWages = Math.max(0, Math.min(gross, ss.wageBase - e.ytd.ssWagesMinor));
  const med = US_RULES.medicare;
  const overBefore = Math.max(0, e.ytd.medicareWagesMinor - med.additionalOver);
  const overAfter = Math.max(0, e.ytd.medicareWagesMinor + gross - med.additionalOver);
  const fit = usFederalMonthly(taxable, p);
  const sit = (US_RULES.noIncomeTaxStates as readonly string[]).includes(p.workState)
    ? 0
    : cents(taxable * US_RULES.flatStateRate);

  add(employee, 'FIT', 'Federal income tax', fit);
  add(employee, 'SS_EE', 'Social Security (employee)', cents(ssWages * ss.rate));
  add(employee, 'MED_EE', 'Medicare (employee)', cents(gross * med.rate));
  add(
    employee,
    'MED_ADD',
    'Additional Medicare',
    cents((overAfter - overBefore) * med.additionalRate),
  );
  add(employee, 'SIT', `State income tax (${p.workState})`, sit);
  add(employer, 'SS_ER', 'Social Security (employer)', cents(ssWages * ss.rate));
  add(employer, 'MED_ER', 'Medicare (employer)', cents(gross * med.rate));
  return {
    ref: e.ref,
    employee,
    employer,
    period: {
      taxableMinor: taxable,
      taxMinor: fit + sit,
      ssWagesMinor: ssWages,
      medicareWagesMinor: gross,
    },
    providerRef: null,
    notes: sit > 0 ? ['State withholding uses a flat illustrative rate'] : [],
  };
}
