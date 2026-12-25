'use client';

import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { money } from '../../lib/money';

interface Both {
  usdMinor: string;
  inrMinor: string | null;
}
interface Summary {
  inrRate: string | null;
  mrr: Both;
  arr: Both;
  mrrByPlan: Record<string, Both>;
  subscriptions: Record<string, number>;
  payingTenants: number;
  churn: { tenants: number; rate: number };
  trialConversion: { started: number; converted: number; rate: number };
  failedPayments: { count: number; usdMinor: string; inrMinor: string | null; pastDueNow: number };
  revenue: { total: Both; byPlan: Record<string, Both>; byOrgType: Record<string, Both> };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

function Amount({ v }: { v: Both }) {
  return (
    <>
      {money(v.usdMinor, 'USD')}
      {v.inrMinor && (
        <span style={{ color: 'var(--eds-color-text-muted)' }}> · {money(v.inrMinor, 'INR')}</span>
      )}
    </>
  );
}

function Breakdown({ title, rows }: { title: string; rows: Record<string, Both> }) {
  const entries = Object.entries(rows).sort(
    ([, a], [, b]) => Number(b.usdMinor) - Number(a.usdMinor),
  );
  return (
    <table className="eds-table">
      <caption style={{ textAlign: 'left', fontWeight: 600 }}>{title}</caption>
      <tbody>
        {entries.length === 0 && (
          <tr>
            <td>—</td>
          </tr>
        )}
        {entries.map(([k, v]) => (
          <tr key={k}>
            <th scope="row" style={{ textAlign: 'left' }}>
              {k}
            </th>
            <td>
              <Amount v={v} />
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Revenue health in USD with INR alongside (draft "Super Admin view"): MRR, ARR, churn, trial conversion. */
export function AnalyticsView() {
  const [from, setFrom] = useState(() => iso(new Date(Date.now() - 29 * 86_400_000)));
  const [to, setTo] = useState(() => iso(new Date()));
  const [s, setS] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<Summary>(`/v1/billing/analytics?from=${from}&to=${to}`)
        .then((r) => {
          setS(r);
          setError(null);
        })
        .catch((e: unknown) => setError(describeError(e))),
    [from, to],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const tile = (label: string, value: ReactNode, note?: string) => (
    <div style={{ border: '1px solid var(--eds-color-border)', borderRadius: 8, padding: 16 }}>
      <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700 }}>{value}</div>
      {note && <div style={{ fontSize: 13, color: 'var(--eds-color-text-muted)' }}>{note}</div>}
    </div>
  );

  return (
    <>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <TextField
          label={t('admin.billing.from')}
          type="date"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
        />
        <TextField
          label={t('admin.billing.to')}
          type="date"
          value={to}
          onChange={(e) => setTo(e.target.value)}
        />
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {!s && !error && <p>{t('common.loading')}</p>}
      {s && (
        <>
          <section
            aria-label={t('admin.analytics.headline')}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: 12,
              marginBottom: 24,
            }}
          >
            {tile(
              t('admin.analytics.mrr'),
              money(s.mrr.usdMinor, 'USD'),
              s.mrr.inrMinor ? money(s.mrr.inrMinor, 'INR') : undefined,
            )}
            {tile(
              t('admin.analytics.arr'),
              money(s.arr.usdMinor, 'USD'),
              s.arr.inrMinor ? money(s.arr.inrMinor, 'INR') : undefined,
            )}
            {tile(t('admin.analytics.paying'), String(s.payingTenants))}
            {tile(
              t('admin.analytics.churn'),
              pct(s.churn.rate),
              t('admin.analytics.churn.note', { count: s.churn.tenants }),
            )}
            {tile(
              t('admin.analytics.conversion'),
              pct(s.trialConversion.rate),
              t('admin.analytics.conversion.note', {
                converted: s.trialConversion.converted,
                started: s.trialConversion.started,
              }),
            )}
            {tile(
              t('admin.analytics.failed'),
              String(s.failedPayments.count),
              t('admin.analytics.failed.note', {
                amount: money(s.failedPayments.usdMinor, 'USD'),
                pastDue: s.failedPayments.pastDueNow,
              }),
            )}
          </section>
          <Card title={t('admin.analytics.revenue')}>
            <p>
              {t('admin.analytics.revenue.total')} <Amount v={s.revenue.total} />
            </p>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: 16,
              }}
            >
              <Breakdown title={t('admin.analytics.byPlan')} rows={s.revenue.byPlan} />
              <Breakdown title={t('admin.analytics.byOrgType')} rows={s.revenue.byOrgType} />
              <Breakdown title={t('admin.analytics.mrrByPlan')} rows={s.mrrByPlan} />
            </div>
          </Card>
          <Card title={t('admin.analytics.states')}>
            <ul>
              {Object.entries(s.subscriptions).map(([state, n]) => (
                <li key={state}>
                  {t(`billing.state.${state}` as MessageKey)}: {n}
                </li>
              ))}
            </ul>
            <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
              {s.inrRate
                ? t('admin.analytics.rateNote', { rate: s.inrRate })
                : t('admin.analytics.noRate')}
            </p>
          </Card>
        </>
      )}
    </>
  );
}
