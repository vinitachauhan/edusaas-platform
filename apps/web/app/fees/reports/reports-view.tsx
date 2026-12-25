'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount, methodLabel, modeLabel } from '../../../lib/fees';
import { dateText, downloadFile, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Collection {
  currency: string;
  totals: {
    collectedMinor: number;
    refundedMinor: number;
    bouncedMinor: number;
    byMethod: Record<string, number>;
    byMode: Record<string, number>;
  };
  payments: {
    id: string;
    receiptNo: string;
    paidOn: string;
    studentName: string;
    groupName: string;
    amountMinor: number;
    method: string;
    mode: string;
    status: string;
  }[];
}

interface Dues {
  currency: string;
  classes: {
    groupId: string;
    groupName: string;
    students: number;
    billedMinor: number;
    concessionMinor: number;
    collectedMinor: number;
    outstandingMinor: number;
    overdueMinor: number;
  }[];
  totals: {
    billedMinor: number;
    collectedMinor: number;
    outstandingMinor: number;
    overdueMinor: number;
  };
}

interface Defaulters {
  currency: string;
  canRemind: boolean;
  defaulters: {
    studentId: string;
    studentName: string;
    groupName: string;
    overdueMinor: number;
    daysOverdue: number;
    oldestDueOn: string;
    contact: string | null;
  }[];
}

const todayLocal = () => new Date().toLocaleDateString('en-CA');

/** Daily collection, dues by class and defaulters, with downloads (ADR 0010 §10). */
export function FeeReportsView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.reports.view');
  const [range, setRange] = useState({ from: todayLocal(), to: todayLocal() });
  const [minDays, setMinDays] = useState('1');
  const [tab, setTab] = useState<'collection' | 'dues' | 'defaulters'>('collection');
  const collection = useResource<Collection>(
    tenant,
    allowed && tab === 'collection'
      ? `/v1/fees/reports/collection?from=${range.from}&to=${range.to}`
      : null,
  );
  const dues = useResource<Dues>(
    tenant,
    allowed && tab === 'dues' ? '/v1/fees/reports/dues' : null,
  );
  const defaulters = useResource<Defaulters>(
    tenant,
    allowed && tab === 'defaulters'
      ? `/v1/fees/reports/defaulters?minDays=${Number(minDays) || 1}`
      : null,
  );
  const { notice, error, busy, run } = useAction();
  const [reminded, setReminded] = useState<string | null>(null);
  if (!tenant) return null;
  const c = info?.tenant.currency ?? 'INR';

  const download = (path: string, name: string, format: 'csv' | 'xlsx') =>
    run(() =>
      downloadFile(
        tenant,
        `${path}${path.includes('?') ? '&' : '?'}format=${format}`,
        `${name}.${format}`,
      ),
    );

  const remind = (ids: string[]) =>
    run(
      () =>
        regionApi<{ queued: number }>(tenant, '/v1/fees/reminders', {
          method: 'POST',
          body: { studentIds: ids },
        }),
      undefined,
      (r) => setReminded(t('fees.remindersQueued', { n: r.queued })),
    );

  const downloads = (path: string, name: string) => (
    <p style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <Button variant="secondary" disabled={busy} onClick={() => void download(path, name, 'csv')}>
        {t('fees.downloadCsv')}
      </Button>
      <Button variant="secondary" disabled={busy} onClick={() => void download(path, name, 'xlsx')}>
        {t('fees.downloadXlsx')}
      </Button>
    </p>
  );

  return (
    <PageShell title={t('fees.reports')}>
      <p>
        <Link href="/fees">{t('fees.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('fees.reports')}</h1>
      {(tenantError || collection.error || dues.error || defaulters.error) && (
        <Alert tone="error">
          {tenantError ?? collection.error ?? dues.error ?? defaulters.error}
        </Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {(reminded ?? notice) && <Alert tone="success">{reminded ?? notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <SelectField
        label={t('fees.report')}
        value={tab}
        onChange={(e) => setTab(e.target.value as typeof tab)}
        options={[
          { value: 'collection', label: t('fees.reportCollection') },
          { value: 'dues', label: t('fees.reportDues') },
          { value: 'defaulters', label: t('fees.reportDefaulters') },
        ]}
      />

      {tab === 'collection' && (
        <Card title={t('fees.reportCollection')}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <TextField
              label={t('fees.from')}
              type="date"
              value={range.from}
              onChange={(e) => setRange({ ...range, from: e.target.value })}
            />
            <TextField
              label={t('fees.to')}
              type="date"
              value={range.to}
              onChange={(e) => setRange({ ...range, to: e.target.value })}
            />
          </div>
          {collection.data && (
            <>
              <p>
                <strong>
                  {t('fees.collected', {
                    amount: amount(collection.data.totals.collectedMinor, c),
                  })}
                </strong>
                {' · '}
                {Object.entries(collection.data.totals.byMethod)
                  .map(([m, v]) => `${methodLabel(m)} ${amount(v, c)}`)
                  .join(' · ')}
              </p>
              <p>
                {Object.entries(collection.data.totals.byMode)
                  .map(([m, v]) => `${modeLabel(m)} ${amount(v, c)}`)
                  .join(' · ')}
                {collection.data.totals.refundedMinor > 0 &&
                  ` · ${t('fees.refundedAmount', { amount: amount(collection.data.totals.refundedMinor, c) })}`}
              </p>
              {downloads(
                `/v1/fees/reports/collection?from=${range.from}&to=${range.to}`,
                `collection-${range.from}-${range.to}`,
              )}
              {!collection.data.payments.length && <p>{t('fees.noPaymentsInRange')}</p>}
              {!!collection.data.payments.length && (
                <div
                  role="region"
                  aria-label={t('fees.reportCollection')}
                  tabIndex={0}
                  style={{ overflowX: 'auto' }}
                >
                  <table className="eds-table">
                    <caption className="eds-sr-only">{t('fees.reportCollection')}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{t('fees.receipt')}</th>
                        <th scope="col">{t('fees.paidOn')}</th>
                        <th scope="col">{t('fees.student')}</th>
                        <th scope="col">{t('fees.amount')}</th>
                        <th scope="col">{t('fees.methodLabel')}</th>
                        <th scope="col">{t('fees.modeLabel')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {collection.data.payments.map((p) => (
                        <tr key={p.id}>
                          <td>{p.receiptNo}</td>
                          <td>{dateText(p.paidOn)}</td>
                          <td>
                            {p.studentName} · {p.groupName}
                          </td>
                          <td>
                            {amount(p.amountMinor, c)}
                            {p.status === 'bounced' && ` · ${t('fees.bouncedStatus')}`}
                          </td>
                          <td>{methodLabel(p.method)}</td>
                          <td>{modeLabel(p.mode)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      )}

      {tab === 'dues' && dues.data && (
        <Card title={t('fees.reportDues')}>
          <p>
            {t('fees.duesSummary', {
              billed: amount(dues.data.totals.billedMinor, c),
              collected: amount(dues.data.totals.collectedMinor, c),
              outstanding: amount(dues.data.totals.outstandingMinor, c),
              overdue: amount(dues.data.totals.overdueMinor, c),
            })}
          </p>
          {downloads('/v1/fees/reports/dues', 'dues')}
          <div
            role="region"
            aria-label={t('fees.reportDues')}
            tabIndex={0}
            style={{ overflowX: 'auto' }}
          >
            <table className="eds-table">
              <caption className="eds-sr-only">{t('fees.reportDues')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('fees.class')}</th>
                  <th scope="col">{t('fees.students')}</th>
                  <th scope="col">{t('fees.billed')}</th>
                  <th scope="col">{t('fees.concession')}</th>
                  <th scope="col">{t('fees.paid')}</th>
                  <th scope="col">{t('fees.balance')}</th>
                  <th scope="col">{t('fees.overdue')}</th>
                </tr>
              </thead>
              <tbody>
                {dues.data.classes.map((g) => (
                  <tr key={g.groupId}>
                    <td>{g.groupName}</td>
                    <td>{g.students}</td>
                    <td>{amount(g.billedMinor, c)}</td>
                    <td>{amount(g.concessionMinor, c)}</td>
                    <td>{amount(g.collectedMinor, c)}</td>
                    <td>{amount(g.outstandingMinor, c)}</td>
                    <td>{amount(g.overdueMinor, c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {tab === 'defaulters' && (
        <Card title={t('fees.reportDefaulters')}>
          <TextField
            label={t('fees.minDays')}
            type="number"
            min={1}
            max={365}
            value={minDays}
            onChange={(e) => setMinDays(e.target.value)}
          />
          {defaulters.data && (
            <>
              {downloads(
                `/v1/fees/reports/defaulters?minDays=${Number(minDays) || 1}`,
                'defaulters',
              )}
              {!defaulters.data.defaulters.length && <p>{t('fees.noDefaulters')}</p>}
              {defaulters.data.canRemind && !!defaulters.data.defaulters.length && (
                <p>
                  <Button
                    disabled={busy}
                    onClick={() => void remind(defaulters.data!.defaulters.map((d) => d.studentId))}
                  >
                    {t('fees.remindAll', { n: defaulters.data.defaulters.length })}
                  </Button>
                </p>
              )}
              {!!defaulters.data.defaulters.length && (
                <div
                  role="region"
                  aria-label={t('fees.reportDefaulters')}
                  tabIndex={0}
                  style={{ overflowX: 'auto' }}
                >
                  <table className="eds-table">
                    <caption className="eds-sr-only">{t('fees.reportDefaulters')}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{t('fees.student')}</th>
                        <th scope="col">{t('fees.overdue')}</th>
                        <th scope="col">{t('fees.oldestDue')}</th>
                        <th scope="col">{t('fees.daysOverdue')}</th>
                        <th scope="col">{t('fees.contact')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {defaulters.data.defaulters.map((d) => (
                        <tr key={d.studentId}>
                          <td>
                            <Link href={`/fees/student?id=${d.studentId}`}>{d.studentName}</Link> ·{' '}
                            {d.groupName}
                          </td>
                          <td>{amount(d.overdueMinor, c)}</td>
                          <td>{dateText(d.oldestDueOn)}</td>
                          <td>{d.daysOverdue}</td>
                          <td>{d.contact ?? '—'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
      )}
    </PageShell>
  );
}
