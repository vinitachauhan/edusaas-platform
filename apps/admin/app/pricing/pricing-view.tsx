'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { money } from '../../lib/money';
import { useStaff, when } from '../../lib/staff';

interface Country {
  country: string;
  name: string;
  currency: string;
  region: string;
  gateway: string;
  taxRegime: string;
  fxSource: 'frankfurter' | 'manual';
  roundingIncrementMinor: string;
  roundingMode: 'nearest' | 'up' | 'down';
  active: boolean;
  rate: { rate: string; date: string; source: string } | null;
  overrides: Record<string, string>;
}
interface FxRow {
  id: string;
  currency: string;
  rate: string;
  date: string;
  source: string;
  fetchedAt: string;
}
interface PlanPrices {
  plans: Array<{
    key: string;
    name: string;
    prices: Array<{
      id: string;
      cycle: string;
      slabMin: number;
      slabMax: number | null;
      unitUsdMinor: string | null;
    }>;
  }>;
}

/** Countries (currency, gateway, rounding), daily FX rates and fixed local prices. */
export function PricingView() {
  const { can } = useStaff();
  const [countries, setCountries] = useState<Country[] | null>(null);
  const [fx, setFx] = useState<FxRow[]>([]);
  const [plans, setPlans] = useState<PlanPrices['plans']>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [manual, setManual] = useState({
    currency: 'INR',
    date: new Date().toISOString().slice(0, 10),
    rate: '',
  });

  const load = useCallback(() => {
    return Promise.all([
      cp<Country[]>('/v1/billing/countries'),
      cp<FxRow[]>('/v1/billing/fx'),
      cp<PlanPrices>('/v1/billing/plans'),
    ])
      .then(([c, f, p]) => {
        setCountries(c);
        setFx(f);
        setPlans(p.plans);
      })
      .catch((e: unknown) => {
        setError(describeError(e));
      });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done: MessageKey) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(t(done));
      await load();
    } catch (e) {
      setError(describeError(e));
    }
  };

  const saveManual = (e: FormEvent) => {
    e.preventDefault();
    void act(() => cp('/v1/billing/fx/manual', { body: manual }), 'admin.saved');
  };

  if (!countries) return error ? <Alert tone="error">{error}</Alert> : <p>{t('common.loading')}</p>;
  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {countries.map((c) => (
        <CountryCard
          key={c.country}
          c={c}
          plans={plans}
          canEdit={can('pricing.manage')}
          act={act}
        />
      ))}
      <Card title={t('admin.fx.title')}>
        <p>{t('admin.fx.intro')}</p>
        {can('pricing.manage') && (
          <>
            <Button
              onClick={() =>
                void act(() => cp('/v1/billing/fx/import', { method: 'POST' }), 'admin.fx.imported')
              }
            >
              {t('admin.fx.import')}
            </Button>
            <form
              onSubmit={saveManual}
              style={{
                display: 'flex',
                gap: 12,
                flexWrap: 'wrap',
                alignItems: 'end',
                marginTop: 16,
              }}
            >
              <TextField
                label={t('admin.fx.currency')}
                maxLength={3}
                value={manual.currency}
                onChange={(e) => setManual({ ...manual, currency: e.target.value.toUpperCase() })}
              />
              <TextField
                label={t('admin.fx.date')}
                type="date"
                value={manual.date}
                onChange={(e) => setManual({ ...manual, date: e.target.value })}
              />
              <TextField
                label={t('admin.fx.rate')}
                hint={t('admin.fx.rate.hint')}
                inputMode="decimal"
                value={manual.rate}
                onChange={(e) => setManual({ ...manual, rate: e.target.value })}
              />
              <Button type="submit" style={{ marginBottom: 16 }} disabled={!manual.rate}>
                {t('admin.fx.manual')}
              </Button>
            </form>
          </>
        )}
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.fx.date')}</th>
              <th scope="col">{t('admin.fx.currency')}</th>
              <th scope="col">{t('admin.fx.rate')}</th>
              <th scope="col">{t('admin.fx.source')}</th>
              <th scope="col">{t('admin.fx.fetched')}</th>
            </tr>
          </thead>
          <tbody>
            {fx.map((r) => (
              <tr key={r.id}>
                <td>{r.date}</td>
                <td>{r.currency}</td>
                <td>{r.rate}</td>
                <td>{r.source}</td>
                <td>{when(r.fetchedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

function CountryCard({
  c,
  plans,
  canEdit,
  act,
}: {
  c: Country;
  plans: PlanPrices['plans'];
  canEdit: boolean;
  act: (fn: () => Promise<unknown>, done: MessageKey) => Promise<void>;
}) {
  const [inc, setInc] = useState(c.roundingIncrementMinor);
  const [mode, setMode] = useState(c.roundingMode);
  const [src, setSrc] = useState(c.fxSource);
  const [price, setPrice] = useState('');
  const [local, setLocal] = useState('');
  const slabs = plans.flatMap((p) =>
    p.prices.map((pr) => ({
      id: pr.id,
      label: `${p.name} · ${t(`billing.cycle.${pr.cycle}` as MessageKey)} · ${pr.slabMax === null ? `${pr.slabMin}+` : `${pr.slabMin}–${pr.slabMax}`}`,
    })),
  );
  return (
    <Card title={`${c.name} (${c.country})`}>
      <p style={{ margin: '0 0 12px' }}>
        {t('admin.country.summary', {
          currency: c.currency,
          region: c.region.toUpperCase(),
          gateway: c.gateway,
          tax: c.taxRegime,
        })}
        <br />
        {c.rate
          ? t('admin.country.rate', {
              rate: c.rate.rate,
              date: c.rate.date,
              source: c.rate.source,
              currency: c.currency,
            })
          : c.currency === 'USD'
            ? t('admin.country.usd')
            : t('admin.country.noRate')}
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void act(
            () =>
              cp(`/v1/billing/countries/${c.country}`, {
                body: { roundingIncrementMinor: inc, roundingMode: mode, fxSource: src },
              }),
            'admin.saved',
          );
        }}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '0 16px',
        }}
      >
        <TextField
          label={t('admin.country.increment')}
          hint={t('admin.country.increment.hint', { example: money(inc, c.currency) })}
          inputMode="numeric"
          value={inc}
          disabled={!canEdit}
          onChange={(e) => setInc(e.target.value.replace(/\D/g, ''))}
        />
        <SelectField
          label={t('admin.country.mode')}
          value={mode}
          disabled={!canEdit}
          onChange={(e) => setMode(e.target.value as Country['roundingMode'])}
          options={(['nearest', 'up', 'down'] as const).map((m) => ({
            value: m,
            label: t(`admin.country.mode.${m}` as MessageKey),
          }))}
        />
        <SelectField
          label={t('admin.country.fxSource')}
          value={src}
          disabled={!canEdit}
          onChange={(e) => setSrc(e.target.value as Country['fxSource'])}
          options={[
            { value: 'frankfurter', label: t('admin.country.fx.frankfurter') },
            { value: 'manual', label: t('admin.country.fx.manual') },
          ]}
        />
        {canEdit && (
          <div style={{ alignSelf: 'end', marginBottom: 16 }}>
            <Button type="submit">{t('common.save')}</Button>
          </div>
        )}
      </form>
      <h3 style={{ fontSize: 17 }}>{t('admin.country.overrides')}</h3>
      {Object.keys(c.overrides).length === 0 ? (
        <p>{t('admin.country.overrides.none')}</p>
      ) : (
        <ul>
          {Object.entries(c.overrides).map(([id, minor]) => (
            <li key={id}>
              {slabs.find((s) => s.id === id)?.label ?? id}: {money(minor, c.currency)}{' '}
              {canEdit && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    void act(
                      () =>
                        cp(`/v1/billing/countries/${c.country}/overrides`, {
                          body: { planPriceId: id, unitMinor: null },
                        }),
                      'admin.saved',
                    )
                  }
                >
                  {t('common.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {canEdit && c.currency !== 'USD' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act(
              () =>
                cp(`/v1/billing/countries/${c.country}/overrides`, {
                  body: { planPriceId: price, unitMinor: local },
                }),
              'admin.saved',
            );
          }}
          style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}
        >
          <SelectField
            label={t('admin.country.slab')}
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            options={[
              { value: '', label: '—' },
              ...slabs.map((s) => ({ value: s.id, label: s.label })),
            ]}
          />
          <TextField
            label={t('admin.country.localMinor', { currency: c.currency })}
            hint={t('admin.country.localMinor.hint')}
            inputMode="numeric"
            value={local}
            onChange={(e) => setLocal(e.target.value.replace(/\D/g, ''))}
          />
          <Button type="submit" disabled={!price || !local} style={{ marginBottom: 16 }}>
            {t('admin.country.setOverride')}
          </Button>
        </form>
      )}
    </Card>
  );
}
