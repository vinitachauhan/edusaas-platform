import { simulateIndia } from './simulated-in';
import { simulateUs } from './simulated-us';
import type { CalculateRequest, Country, EmployeeResult, PayrollProvider } from './types';

/**
 * The simulated provider (ADR 0013 §5): reference rules for both countries, for
 * development and tests only. The worker refuses it in staging and production, as it
 * refuses the log message sender.
 */
export class SimulatedPayrollProvider implements PayrollProvider {
  readonly name = 'simulated';
  readonly countries: readonly Country[] = ['IN', 'US'];
  readonly batchSize = 100;
  /** Calls made, for tests of batching. */
  calls = 0;

  async calculate(req: CalculateRequest): Promise<EmployeeResult[]> {
    if (req.employees.length > this.batchSize)
      throw new Error(`At most ${this.batchSize} employees per call`);
    this.calls++;
    return req.employees.map((e, i) => {
      const r = req.country === 'IN' ? simulateIndia(e, req.periodStart) : simulateUs(e);
      return { ...r, providerRef: `sim_${req.periodStart.slice(0, 7)}_${this.calls}_${i}` };
    });
  }
}

/** Picks the provider for a country; a missing one is a configuration error. */
export type ProviderFor = (country: Country) => PayrollProvider;

export function providerRegistry(providers: readonly PayrollProvider[]): ProviderFor {
  return (country) => {
    const p = providers.find((x) => x.countries.includes(country));
    if (!p) throw new Error(`No payroll provider is configured for ${country}`);
    return p;
  };
}

/** Calls the provider in batches and checks it answered for exactly these employees. */
export async function calculateAll(
  provider: PayrollProvider,
  req: CalculateRequest,
): Promise<Map<string, EmployeeResult>> {
  const out = new Map<string, EmployeeResult>();
  for (let i = 0; i < req.employees.length; i += provider.batchSize) {
    const batch = req.employees.slice(i, i + provider.batchSize);
    const res = await provider.calculate({ ...req, employees: batch });
    const want = new Set(batch.map((e) => e.ref));
    for (const r of res) {
      if (!want.has(r.ref) || out.has(r.ref))
        throw new Error(`The payroll provider answered for an unexpected employee ${r.ref}`);
      out.set(r.ref, r);
    }
    for (const ref of want)
      if (!out.has(ref)) throw new Error(`The payroll provider did not answer for ${ref}`);
  }
  return out;
}

/** Provider names a deployment can choose; a vendor adapter adds its own (Q6). */
export const PAYROLL_PROVIDERS = ['simulated', 'none'] as const;
export type PayrollProviderName = (typeof PAYROLL_PROVIDERS)[number];

/** The provider registry for a configured name; `none` leaves payroll unable to compute. */
export function payrollProviderFrom(name: PayrollProviderName): ProviderFor | undefined {
  if (name === 'none') return undefined;
  return providerRegistry([new SimulatedPayrollProvider()]);
}
