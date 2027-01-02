'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { methodLabel, payLabel, saleStatusLabel } from '../../../lib/canteen';
import { money } from '../../../lib/money';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

interface Summary {
  currency: string;
  sales: {
    payMethod: string;
    status: string;
    count: number;
    totalMinor: number;
    taxMinor: number;
  }[];
  topItems: { itemId: string; name: string; quantity: number; amountMinor: number }[];
  topups: { method: string; count: number; totalMinor: number }[];
  wallets: { count: number; balanceMinor: number; negative: number };
  unpaid: { count: number; totalMinor: number };
  dietOverrides: number;
}

interface Check {
  checkedOn: string;
  currency: string;
  walletsMinor: number;
  entriesMinor: number;
  ledgerMinor: number;
  balanced: boolean;
}

const todayIso = () => new Date().toISOString().slice(0, 10);

/** Canteen reports: sales, best sellers, top-ups, wallets and the balance checks. */
export function ReportsView() {
  use(browser('The canteen belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('canteen') && can('canteen.reports');
  const [from, setFrom] = useState(todayIso);
  const [to, setTo] = useState(todayIso);
  const sum = useResource<Summary>(
    tenant,
    on ? `/v1/canteen/reports/summary?from=${from}&to=${to}` : null,
  );
  const checks = useResource<{ checks: Check[] }>(
    tenant,
    on ? '/v1/canteen/reports/balance-check' : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const c = sum.data?.currency ?? info?.tenant.currency ?? 'INR';
  const runCheck = () =>
    void run(
      () => regionApi(tenant, '/v1/canteen/reports/balance-check', { method: 'POST' }),
      t('ca.checkRun'),
      () => checks.reload(),
    );

  return (
    <PageShell title={t('ca.reports')}>
      <p>
        <Link href="/canteen">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ca.reports')}</h1>
      {(tenantError || sum.error) && <Alert tone="error">{tenantError ?? sum.error}</Alert>}
      {info && !on && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {on && (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <TextField
            label={t('ca.from')}
            type="date"
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
          <TextField
            label={t('ca.to')}
            type="date"
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </div>
      )}
      {sum.data && (
        <>
          <Card title={t('ca.salesCard')}>
            <p>
              {t('ca.walletsSummary', {
                count: sum.data.wallets.count,
                balance: money(sum.data.wallets.balanceMinor, c),
                negative: sum.data.wallets.negative,
              })}
            </p>
            <p>
              {t('ca.unpaidSummary', {
                count: sum.data.unpaid.count,
                total: money(sum.data.unpaid.totalMinor, c),
              })}
              {' · '}
              {t('ca.overridesSummary', { count: sum.data.dietOverrides })}
            </p>
            {sum.data.sales.length === 0 ? (
              <p>{t('ca.noSales')}</p>
            ) : (
              <TableRegion label={t('ca.salesCard')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.payWith')}</th>
                    <th scope="col">{t('ca.status')}</th>
                    <th scope="col">{t('ca.count')}</th>
                    <th scope="col">{t('ca.amount')}</th>
                    <th scope="col">{t('ca.tax')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sum.data.sales.map((s) => (
                    <tr key={`${s.payMethod}-${s.status}`}>
                      <td>{payLabel(s.payMethod)}</td>
                      <td>{saleStatusLabel(s.status)}</td>
                      <td>{s.count}</td>
                      <td>{money(s.totalMinor, c)}</td>
                      <td>{money(s.taxMinor, c)}</td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            )}
          </Card>
          {sum.data.topItems.length > 0 && (
            <Card title={t('ca.topItems')}>
              <TableRegion label={t('ca.topItems')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.itemName')}</th>
                    <th scope="col">{t('ca.quantity')}</th>
                    <th scope="col">{t('ca.amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sum.data.topItems.map((i) => (
                    <tr key={i.itemId}>
                      <td>{i.name}</td>
                      <td>{i.quantity}</td>
                      <td>{money(i.amountMinor, c)}</td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            </Card>
          )}
          {sum.data.topups.length > 0 && (
            <Card title={t('ca.topupsCard')}>
              <TableRegion label={t('ca.topupsCard')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.method')}</th>
                    <th scope="col">{t('ca.count')}</th>
                    <th scope="col">{t('ca.amount')}</th>
                  </tr>
                </thead>
                <tbody>
                  {sum.data.topups.map((x) => (
                    <tr key={x.method}>
                      <td>{methodLabel(x.method)}</td>
                      <td>{x.count}</td>
                      <td>{money(x.totalMinor, c)}</td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            </Card>
          )}
        </>
      )}
      {on && (
        <Card title={t('ca.balanceChecks')}>
          <p>{t('ca.balanceChecksHint')}</p>
          <Button variant="secondary" disabled={busy} onClick={runCheck}>
            {t('ca.runCheck')}
          </Button>
          {checks.data && checks.data.checks.length > 0 && (
            <TableRegion label={t('ca.balanceChecks')}>
              <thead>
                <tr>
                  <th scope="col">{t('ca.date')}</th>
                  <th scope="col">{t('ca.walletsCol')}</th>
                  <th scope="col">{t('ca.entriesCol')}</th>
                  <th scope="col">{t('ca.ledgerCol')}</th>
                  <th scope="col">{t('ca.status')}</th>
                </tr>
              </thead>
              <tbody>
                {checks.data.checks.map((k) => (
                  <tr key={`${k.checkedOn}-${k.currency}`}>
                    <td>{dateText(k.checkedOn)}</td>
                    <td>{money(k.walletsMinor, k.currency)}</td>
                    <td>{money(k.entriesMinor, k.currency)}</td>
                    <td>{money(k.ledgerMinor, k.currency)}</td>
                    <td>{k.balanced ? t('ca.balanced') : t('ca.unbalanced')}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}
    </PageShell>
  );
}
