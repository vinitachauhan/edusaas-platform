import { Inject, Injectable, Logger } from '@nestjs/common';
import { sql } from 'kysely';
import { formatDecimal, isPositiveDecimal, parseDecimal } from '@edusaas/billing';
import { AppError, badRequest } from '@edusaas/http';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { FX_PROVIDER, type FxProvider } from './infra';

export interface LockedRate {
  /** null for USD, which needs no conversion. */
  id: string | null;
  rate: string;
  date: string;
  source: string;
}

export const isoDate = (d: Date) => d.toISOString().slice(0, 10);

/**
 * Daily USD rates; every document stores the row it used (draft "Currency rules").
 * A rate is "the latest on or before the day" for the country's configured source.
 */
@Injectable()
export class FxService {
  private readonly logger = new Logger('FX');

  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    @Inject(FX_PROVIDER) private readonly provider: FxProvider,
  ) {}

  async rateFor(currency: string, at: Date, source: 'frankfurter' | 'manual'): Promise<LockedRate> {
    if (currency === 'USD')
      return { id: null, rate: '1.00000000', date: isoDate(at), source: 'identity' };
    const r = await this.db
      .selectFrom('platform.fx_rate')
      .select(['id', 'rate', sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'), 'source'])
      .where('quote', '=', currency)
      .where('source', '=', source)
      .where('rate_date', '<=', sql<Date>`${isoDate(at)}::date`)
      .orderBy('rate_date', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!r)
      throw new AppError(
        503,
        'fx_rate_missing',
        `No ${source} USD→${currency} rate yet. Import or enter one in the Admin console.`,
      );
    return { id: r.id, rate: formatDecimal(parseDecimal(r.rate)), date: r.day, source: r.source };
  }

  /** Imports today's rates for every currency whose country uses the provider. Idempotent per day. */
  async importDaily(): Promise<{ date: string; imported: string[] }> {
    const currencies = (
      await this.db
        .selectFrom('platform.country_profile')
        .select('currency')
        .distinct()
        .where('active', '=', true)
        .where('fx_source', '=', this.provider.source)
        .where('currency', '<>', 'USD')
        .execute()
    ).map((r) => r.currency);
    if (!currencies.length) return { date: isoDate(new Date()), imported: [] };
    const q = await this.provider.latest(currencies);
    const imported: string[] = [];
    for (const [quote, rate] of Object.entries(q.rates)) {
      if (!currencies.includes(quote) || !isPositiveDecimal(rate)) continue;
      const r = await this.db
        .insertInto('platform.fx_rate')
        .values({
          rate_date: q.date,
          quote,
          rate: formatDecimal(parseDecimal(rate)),
          source: this.provider.source,
        })
        .onConflict((oc) => oc.columns(['rate_date', 'base', 'quote', 'source']).doNothing())
        .executeTakeFirst();
      if (Number(r.numInsertedOrUpdatedRows ?? 0) > 0) imported.push(quote);
    }
    this.logger.log(`Imported ${imported.length} rate(s) for ${q.date}`);
    return { date: q.date, imported };
  }

  async setManual(
    currency: string,
    date: string,
    rate: string,
    staffId: string | null,
  ): Promise<string> {
    if (!/^[A-Z]{3}$/.test(currency) || currency === 'USD')
      throw badRequest('invalid_currency', 'Choose a currency other than USD');
    if (!isPositiveDecimal(rate))
      throw badRequest('invalid_rate', 'Enter a positive rate such as 83.25');
    const row = await this.db
      .insertInto('platform.fx_rate')
      .values({
        rate_date: date,
        quote: currency,
        rate: formatDecimal(parseDecimal(rate)),
        source: 'manual',
        created_by: staffId,
      })
      .onConflict((oc) =>
        oc
          .columns(['rate_date', 'base', 'quote', 'source'])
          .doUpdateSet({ rate: formatDecimal(parseDecimal(rate)), created_by: staffId }),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    return row.id;
  }
}
