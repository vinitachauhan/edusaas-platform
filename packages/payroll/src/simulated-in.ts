import { monthsRemaining } from './compute';
import type { EmployeeInput, EmployeeResult, IndiaProfile, StatLine } from './types';

/**
 * Reference rules for India (ADR 0013 §5), in paise. NOT FILING-GRADE: dated reference
 * data for development and tests. Real figures come from the payroll-compliance
 * provider, which tracks the labour codes, state notifications and the Finance Act.
 */
export const INDIA_RULES = {
  label: 'Reference rules: EPF/ESI as notified; income tax new regime FY 2025-26 slabs',
  pf: { rate: 0.12, wageCeiling: 15_000_00, epsRate: 0.0833, epsMax: 1_250_00 },
  esi: { employee: 0.0075, employer: 0.0325, grossLimit: 21_000_00 },
  /** Monthly professional tax by monthly gross; February amount where it differs. */
  pt: {
    MH: {
      slabs: [
        [7_500_00, 0],
        [10_000_00, 175_00],
        [Infinity, 200_00],
      ],
      february: 300_00,
    },
    KA: {
      slabs: [
        [24_999_00, 0],
        [Infinity, 200_00],
      ],
      february: 300_00,
    },
    WB: {
      slabs: [
        [10_000_00, 0],
        [15_000_00, 110_00],
        [25_000_00, 130_00],
        [40_000_00, 150_00],
        [Infinity, 200_00],
      ],
      february: null,
    },
    TS: {
      slabs: [
        [15_000_00, 0],
        [20_000_00, 150_00],
        [Infinity, 200_00],
      ],
      february: null,
    },
    GJ: {
      slabs: [
        [11_999_00, 0],
        [Infinity, 200_00],
      ],
      february: null,
    },
  } as Record<string, { slabs: [number, number][]; february: number | null }>,
  tax: {
    standardDeduction: 75_000_00,
    /** Upper bound of each slab and its rate. */
    slabs: [
      [4_00_000_00, 0],
      [8_00_000_00, 0.05],
      [12_00_000_00, 0.1],
      [16_00_000_00, 0.15],
      [20_00_000_00, 0.2],
      [24_00_000_00, 0.25],
      [Infinity, 0.3],
    ] as [number, number][],
    rebateLimit: 12_00_000_00,
    cess: 0.04,
    noPanRate: 0.2,
  },
} as const;

/** Whole rupees, half up (EPF and income tax round to the rupee). */
const rupee = (paise: number) => Math.round(paise / 100) * 100;
/** ESI rounds contributions up to the next rupee. */
const rupeeUp = (paise: number) => Math.ceil(Math.round(paise) / 100) * 100;

/** Yearly income tax (paise) on taxable income, new regime, with rebate and cess. */
export function indiaAnnualTax(taxable: number): number {
  const t = INDIA_RULES.tax;
  let tax = 0;
  let lower = 0;
  for (const [upper, rate] of t.slabs) {
    if (taxable > lower) tax += (Math.min(taxable, upper) - lower) * rate;
    lower = upper;
  }
  // Section 87A: nothing up to the limit; above it, never more tax than income over it.
  if (taxable <= t.rebateLimit) tax = 0;
  else tax = Math.min(tax, taxable - t.rebateLimit);
  return rupee(tax * (1 + t.cess));
}

export function professionalTax(state: string, grossMinor: number, month: number): number {
  const s = INDIA_RULES.pt[state];
  if (!s) return 0;
  const slab = s.slabs.find(([upper]) => grossMinor <= upper)!;
  if (slab[1] > 0 && month === 2 && s.february) return s.february;
  return slab[1];
}

export function simulateIndia(e: EmployeeInput, periodStart: string): EmployeeResult {
  const p = e.profile as IndiaProfile;
  const month = Number(periodStart.slice(5, 7));
  const gross = e.earnings.reduce((a, x) => a + x.amountMinor, 0);
  const taxable = e.earnings.filter((x) => x.taxable).reduce((a, x) => a + x.amountMinor, 0);
  const employee: StatLine[] = [];
  const employer: StatLine[] = [];
  const notes: string[] = [];
  const add = (to: StatLine[], code: string, label: string, amountMinor: number) => {
    if (amountMinor > 0) to.push({ code, label, amountMinor });
  };

  if (p.pfEnabled && e.pfWageMinor > 0) {
    const r = INDIA_RULES.pf;
    const capped = Math.min(e.pfWageMinor, r.wageCeiling);
    const base = p.pfOnFullBasic ? e.pfWageMinor : capped;
    const ee = rupee(base * r.rate);
    const eps = Math.min(rupee(capped * r.epsRate), r.epsMax);
    add(employee, 'PF_EE', 'Provident fund (employee)', ee);
    add(employer, 'PF_ER_EPF', 'Provident fund (employer EPF)', rupee(base * r.rate) - eps);
    add(employer, 'PF_ER_EPS', 'Provident fund (employer EPS)', eps);
  }
  if (p.esiEnabled && gross > 0 && gross <= INDIA_RULES.esi.grossLimit) {
    add(employee, 'ESI_EE', 'ESI (employee)', rupeeUp(gross * INDIA_RULES.esi.employee));
    add(employer, 'ESI_ER', 'ESI (employer)', rupeeUp(gross * INDIA_RULES.esi.employer));
  }
  if (p.ptState !== 'NONE') {
    if (!INDIA_RULES.pt[p.ptState]) notes.push(`No professional-tax table for ${p.ptState}`);
    add(employee, 'PT', 'Professional tax', professionalTax(p.ptState, gross, month));
  }
  if (p.taxRegime === 'old') notes.push('Old tax regime is left to the provider: new regime used');

  // TDS: projected yearly tax less tax already deducted, spread over the months left.
  const left = monthsRemaining('IN', periodStart);
  const projected = e.ytd.taxableMinor + taxable * left;
  const yearly = indiaAnnualTax(Math.max(0, projected - INDIA_RULES.tax.standardDeduction));
  let tds = Math.max(0, rupee((yearly - e.ytd.taxMinor) / left));
  if (!p.panProvided && yearly > 0) tds = Math.max(tds, rupee(taxable * INDIA_RULES.tax.noPanRate));
  add(employee, 'TDS', 'Income tax (TDS)', tds);

  return {
    ref: e.ref,
    employee,
    employer,
    period: { taxableMinor: taxable, taxMinor: tds, ssWagesMinor: 0, medicareWagesMinor: 0 },
    providerRef: null,
    notes,
  };
}
