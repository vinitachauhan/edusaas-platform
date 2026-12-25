import { Inject, Injectable } from '@nestjs/common';
import { convertFromUsd, convertToUsd, monthlyEquivalent } from '@edusaas/billing';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { big } from './catalogue.service';
import { FxService } from './fx.service';

/**
 * Super Admin revenue view (draft "Super Admin view"): MRR, ARR, churn, trial
 * conversion, failed payments and revenue by plan and org type. Amounts are
 * converted to USD at each document's own locked rate, with INR alongside at the
 * latest rate. Figures exclude tax.
 */
@Injectable()
export class AnalyticsService {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly fx: FxService,
  ) {}

  async summary(from: Date, to: Date) {
    const paying = await this.db
      .selectFrom('platform.subscription as s')
      .innerJoin('platform.billing_account as a', 'a.tenant_id', 's.tenant_id')
      .leftJoin('platform.tenant_directory as d', 'd.tenant_id', 's.tenant_id')
      .select([
        's.tenant_id',
        's.plan_key',
        's.cycle',
        's.state',
        's.recurring_minor',
        's.period_fx_rate',
        'a.currency',
        'd.org_type',
      ])
      .where('s.state', 'in', ['active', 'past_due', 'cancelled'])
      .where('s.recurring_minor', 'is not', null)
      .execute();
    let mrrUsd = 0n;
    const mrrByPlan: Record<string, bigint> = {};
    for (const s of paying) {
      const local = monthlyEquivalent(big(s.recurring_minor), s.cycle);
      const usd = convertToUsd(local, s.period_fx_rate ?? '1', s.currency);
      mrrUsd += usd;
      mrrByPlan[s.plan_key] = (mrrByPlan[s.plan_key] ?? 0n) + usd;
    }

    const counts = await this.db
      .selectFrom('platform.subscription')
      .select(['state', (eb) => eb.fn.countAll<string>().as('n')])
      .groupBy('state')
      .execute();
    const byState = Object.fromEntries(counts.map((c) => [c.state, Number(c.n)])) as Record<
      string,
      number
    >;

    const churned = await this.db
      .selectFrom('platform.billing_event')
      .select((eb) => eb.fn.count<string>('tenant_id').distinct().as('n'))
      .where('kind', '=', 'state.changed')
      .where('from_state', 'in', ['active', 'past_due', 'cancelled'])
      .where('to_state', 'in', ['read_only', 'suspended'])
      .where('at', '>=', from)
      .where('at', '<', to)
      .executeTakeFirstOrThrow();
    const churnCount = Number(churned.n);
    const churnBase = paying.length + churnCount;

    const trials = await this.db
      .selectFrom('platform.billing_event')
      .select('tenant_id')
      .where('kind', '=', 'subscription.started')
      .where('reason', '=', 'trial')
      .where('at', '>=', from)
      .where('at', '<', to)
      .execute();
    const converted = trials.length
      ? await this.db
          .selectFrom('platform.billing_event')
          .select((eb) => eb.fn.count<string>('tenant_id').distinct().as('n'))
          .where('kind', '=', 'payment.received')
          .where('reason', '=', 'purchase')
          .where(
            'tenant_id',
            'in',
            trials.map((t) => t.tenant_id),
          )
          .executeTakeFirstOrThrow()
      : { n: '0' };

    const failed = await this.db
      .selectFrom('platform.payment as p')
      .innerJoin('platform.invoice as i', 'i.id', 'p.invoice_id')
      .select(['p.amount_minor', 'p.currency', 'i.fx_rate'])
      .where('p.status', '=', 'failed')
      .where('p.created_at', '>=', from)
      .where('p.created_at', '<', to)
      .execute();
    const failedUsd = failed.reduce(
      (s, f) => s + convertToUsd(big(f.amount_minor), f.fx_rate, f.currency),
      0n,
    );

    const paid = await this.db
      .selectFrom('platform.invoice as i')
      .leftJoin('platform.tenant_directory as d', 'd.tenant_id', 'i.tenant_id')
      .select(['i.plan_key', 'd.org_type', 'i.taxable_minor', 'i.fx_rate', 'i.currency'])
      .where('i.status', '=', 'paid')
      .where('i.paid_at', '>=', from)
      .where('i.paid_at', '<', to)
      .execute();
    const byPlan: Record<string, bigint> = {};
    const byOrgType: Record<string, bigint> = {};
    let revenueUsd = 0n;
    for (const p of paid) {
      const usd = convertToUsd(big(p.taxable_minor), p.fx_rate, p.currency);
      revenueUsd += usd;
      byPlan[p.plan_key ?? 'other'] = (byPlan[p.plan_key ?? 'other'] ?? 0n) + usd;
      byOrgType[p.org_type ?? 'unknown'] = (byOrgType[p.org_type ?? 'unknown'] ?? 0n) + usd;
    }

    let inrRate: string | null = null;
    try {
      inrRate = (await this.fx.rateFor('INR', new Date(), 'frankfurter')).rate;
    } catch {
      try {
        inrRate = (await this.fx.rateFor('INR', new Date(), 'manual')).rate;
      } catch {
        inrRate = null;
      }
    }
    const both = (usd: bigint) => ({
      usdMinor: usd.toString(),
      inrMinor: inrRate ? convertFromUsd(usd, inrRate, 'INR').toString() : null,
    });
    const map = (m: Record<string, bigint>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, both(v)]));
    return {
      from,
      to,
      inrRate,
      mrr: both(mrrUsd),
      arr: both(mrrUsd * 12n),
      mrrByPlan: map(mrrByPlan),
      subscriptions: byState,
      payingTenants: paying.length,
      churn: { tenants: churnCount, rate: churnBase ? churnCount / churnBase : 0 },
      trialConversion: {
        started: trials.length,
        converted: Number(converted.n),
        rate: trials.length ? Number(converted.n) / trials.length : 0,
      },
      failedPayments: {
        count: failed.length,
        ...both(failedUsd),
        pastDueNow: byState.past_due ?? 0,
      },
      revenue: { total: both(revenueUsd), byPlan: map(byPlan), byOrgType: map(byOrgType) },
    };
  }
}
