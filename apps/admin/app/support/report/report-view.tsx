'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';

interface Summary {
  tickets: number;
  medianFirstResponseMinutes: number | null;
  p90FirstResponseMinutes: number | null;
  breachRate: number;
  csatResponses: number;
  csatAverage: number | null;
  csatPositive: number | null;
}
interface Report {
  from: string;
  to: string;
  total: Summary;
  byPlan: Array<Summary & { key: string }>;
  byPriority: Array<Summary & { key: string }>;
  byQueue: Array<Summary & { key: string }>;
  openNow: number;
  openBreached: number;
}

const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v * 1000) / 10}%`);
const mins = (v: number | null) =>
  v == null
    ? '—'
    : v >= 120
      ? t('admin.report.hm', { h: Math.floor(v / 60), m: v % 60 })
      : t('admin.sla.minutes', { count: v });

function Table({ title, rows }: { title: string; rows: Array<Summary & { key: string }> }) {
  return (
    <Card title={title}>
      {rows.length === 0 ? (
        <p>{t('admin.report.empty')}</p>
      ) : (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.report.group')}</th>
              <th scope="col">{t('admin.report.tickets')}</th>
              <th scope="col">{t('admin.report.median')}</th>
              <th scope="col">{t('admin.report.p90')}</th>
              <th scope="col">{t('admin.report.breachRate')}</th>
              <th scope="col">{t('admin.report.csat')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <th scope="row">{r.key}</th>
                <td>{r.tickets}</td>
                <td>{mins(r.medianFirstResponseMinutes)}</td>
                <td>{mins(r.p90FirstResponseMinutes)}</td>
                <td>{pct(r.breachRate)}</td>
                <td>
                  {r.csatAverage == null
                    ? '—'
                    : t('admin.report.csatValue', {
                        avg: r.csatAverage.toFixed(1),
                        positive: pct(r.csatPositive),
                        count: r.csatResponses,
                      })}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** SLA report (ADR 0006 §4): first response in business minutes, breach rate and CSAT. */
export function ReportView() {
  const [range, setRange] = useState({ from: '', to: '' });
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback((f: { from: string; to: string }) => {
    const qs = new URLSearchParams();
    if (f.from) qs.set('from', f.from);
    if (f.to) qs.set('to', f.to);
    return cp<Report>(`/v1/support/sla/report?${qs}`)
      .then((x) => {
        setR(x);
        setError(null);
      })
      .catch((e: unknown) => setError(describeError(e)));
  }, []);
  useEffect(() => {
    void load({ from: '', to: '' });
  }, [load]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void load(range);
  };

  return (
    <>
      <p>
        <Link href="/support">{t('admin.support.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      <form
        onSubmit={submit}
        style={{ display: 'flex', gap: 16, alignItems: 'end', flexWrap: 'wrap' }}
      >
        <TextField
          label={t('admin.report.from')}
          type="date"
          value={range.from}
          onChange={(e) => setRange({ ...range, from: e.target.value })}
        />
        <TextField
          label={t('admin.report.to')}
          type="date"
          value={range.to}
          onChange={(e) => setRange({ ...range, to: e.target.value })}
        />
        <div style={{ marginBottom: 16 }}>
          <Button type="submit">{t('admin.report.run')}</Button>
        </div>
      </form>
      {r && (
        <>
          <Card title={t('admin.report.summary')}>
            <p style={{ margin: 0 }}>
              {t('admin.report.range', { from: r.from.slice(0, 10), to: r.to.slice(0, 10) })}
              <br />
              {t('admin.report.totals', {
                count: r.total.tickets,
                breach: pct(r.total.breachRate),
                median: mins(r.total.medianFirstResponseMinutes),
              })}
              <br />
              {t('admin.report.openNow', { open: r.openNow, breached: r.openBreached })}
            </p>
            <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
              {t('admin.report.note')}
            </p>
          </Card>
          <Table title={t('admin.report.byPriority')} rows={r.byPriority} />
          <Table title={t('admin.report.byPlan')} rows={r.byPlan} />
          <Table title={t('admin.report.byQueue')} rows={r.byQueue} />
        </>
      )}
    </>
  );
}
