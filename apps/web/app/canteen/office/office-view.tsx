'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import {
  type Sale,
  type Wallet,
  methodOptions,
  newKey,
  payLabel,
  saleStatusLabel,
  toMinor,
} from '../../../lib/canteen';
import { money } from '../../../lib/money';
import { branchOptions, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

type Row = Wallet & {
  studentId: string | null;
  staffId: string | null;
  name: string | null;
  code: string | null;
  unpaidSales: number;
};

const todayIso = () => new Date().toISOString().slice(0, 10);

/** The canteen office: top-ups, refunds, unpaid sales, voids and postpaid billing. */
export function OfficeView() {
  use(browser('The canteen belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('canteen') && (can('canteen.collect') || can('canteen.refund'));
  const currency = info?.tenant.currency ?? 'INR';
  const { structure } = useStructure(tenant, on);
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState('');
  const branch = branchId || branches[0]?.value || '';
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const wallets = useResource<{ wallets: Row[] }>(
    tenant,
    on && branch
      ? `/v1/canteen/wallets?branchId=${branch}&filter=${filter}${search ? `&q=${encodeURIComponent(search)}` : ''}`
      : null,
  );
  const unpaid = useResource<{ sales: Sale[] }>(
    tenant,
    on && branch ? `/v1/canteen/sales?branchId=${branch}&status=unpaid` : null,
  );
  const today = useResource<{ sales: Sale[] }>(
    tenant,
    on && branch ? `/v1/canteen/sales?branchId=${branch}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [sel, setSel] = useState<Row | null>(null);
  const [top, setTop] = useState({ amount: '', method: 'cash', reference: '' });
  const [refund, setRefund] = useState({ amount: '', method: 'cash', reason: '' });
  const [through, setThrough] = useState(todayIso);
  const [done, setDone] = useState<string | null>(null);
  if (!tenant) return null;
  const reloadAll = () => Promise.all([wallets.reload(), unpaid.reload(), today.reload()]);

  const doTopup = (e: FormEvent) => {
    e.preventDefault();
    const amountMinor = toMinor(top.amount);
    if (!sel || !amountMinor) return;
    void run(
      () =>
        regionApi<{ topup: { receiptNo: string }; balanceMinor: number }>(
          tenant,
          '/v1/canteen/topups',
          {
            method: 'POST',
            body: {
              studentId: sel.studentId,
              staffId: sel.staffId,
              amountMinor,
              method: top.method,
              reference: top.reference || null,
              idempotencyKey: newKey(),
            },
          },
        ),
      undefined,
      async (r) => {
        setTop({ amount: '', method: top.method, reference: '' });
        setDone(
          t('ca.topupRecorded', {
            receipt: r.topup.receiptNo,
            balance: money(r.balanceMinor, currency),
          }),
        );
        setSel(null);
        await reloadAll();
      },
    );
  };
  const doRefund = (e: FormEvent) => {
    e.preventDefault();
    const amountMinor = toMinor(refund.amount);
    if (!sel || !amountMinor) return;
    void run(
      () =>
        regionApi(tenant, '/v1/canteen/refunds', {
          method: 'POST',
          body: { walletId: sel.id, amountMinor, method: refund.method, reason: refund.reason },
        }),
      t('ca.refunded'),
      async () => {
        setRefund({ amount: '', method: 'cash', reason: '' });
        setSel(null);
        await reloadAll();
      },
    );
  };
  const settle = (s: Sale, method: 'cash' | 'wallet') =>
    void run(
      () =>
        regionApi(tenant, `/v1/canteen/sales/${s.id}/settle`, { method: 'POST', body: { method } }),
      t('ca.settled'),
      reloadAll,
    );
  const voidSale = (s: Sale) => {
    const reason = window.prompt(t('ca.voidReason'));
    if (!reason || reason.trim().length < 1) return;
    void run(
      () =>
        regionApi(tenant, `/v1/canteen/sales/${s.id}/void`, { method: 'POST', body: { reason } }),
      t('ca.voided'),
      reloadAll,
    );
  };
  const bill = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ invoices: unknown[] }>(tenant, '/v1/canteen/billing/run', {
          method: 'POST',
          body: { through, branchId: branch },
        }),
      undefined,
      (r) => setDone(t('ca.billed', { n: r.invoices.length })),
    );
  };

  return (
    <PageShell title={t('ca.office')}>
      <p>
        <Link href="/canteen">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ca.office')}</h1>
      {(tenantError || wallets.error) && <Alert tone="error">{tenantError ?? wallets.error}</Alert>}
      {info && !on && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {(done ?? notice) && <Alert tone="success">{done ?? notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {on && (
        <>
          {branches.length > 1 && (
            <SelectField
              label={t('tr.branch')}
              options={branches}
              value={branch}
              onChange={(e) => setBranchId(e.target.value)}
            />
          )}
          <Card title={t('ca.wallets')}>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setSearch(q.trim());
              }}
              style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
            >
              <TextField
                label={t('ca.searchPeople')}
                value={q}
                onChange={(e) => setQ(e.target.value)}
              />
              <SelectField
                label={t('ca.show')}
                options={[
                  { value: 'all', label: t('ca.showAll') },
                  { value: 'negative', label: t('ca.showNegative') },
                  { value: 'unpaid', label: t('ca.showUnpaid') },
                ]}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              <Button type="submit">{t('ca.find')}</Button>
            </form>
            <p>{t('ca.walletsHint')}</p>
            {wallets.data && wallets.data.wallets.length > 0 && (
              <TableRegion label={t('ca.wallets')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.person')}</th>
                    <th scope="col">{t('ca.balanceCol')}</th>
                    <th scope="col">{t('ca.unpaidCol')}</th>
                    <th scope="col">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {wallets.data.wallets.map((w) => (
                    <tr key={w.id}>
                      <td>
                        {w.name}
                        {w.code && ` (${w.code})`}
                      </td>
                      <td>{money(w.balanceMinor, currency)}</td>
                      <td>{w.unpaidSales || '—'}</td>
                      <td>
                        <Button variant="secondary" onClick={() => setSel(w)}>
                          {t('ca.open', { name: w.name ?? '' })}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            )}
          </Card>

          {sel && (
            <Card
              title={t('ca.walletOf', {
                name: sel.name ?? '',
                balance: money(sel.balanceMinor, currency),
              })}
            >
              {can('canteen.collect') && (
                <form onSubmit={doTopup}>
                  <h2 style={{ fontSize: 18 }}>{t('ca.takeTopup')}</h2>
                  <TextField
                    label={t('ca.topupAmount', { currency })}
                    inputMode="decimal"
                    required
                    value={top.amount}
                    onChange={(e) => setTop({ ...top, amount: e.target.value })}
                  />
                  <SelectField
                    label={t('ca.method')}
                    options={methodOptions}
                    value={top.method}
                    onChange={(e) => setTop({ ...top, method: e.target.value })}
                  />
                  <TextField
                    label={t('ca.reference')}
                    maxLength={120}
                    value={top.reference}
                    onChange={(e) => setTop({ ...top, reference: e.target.value })}
                  />
                  <Button type="submit" disabled={busy}>
                    {t('ca.recordTopup')}
                  </Button>
                </form>
              )}
              {can('canteen.refund') && sel.balanceMinor > 0 && (
                <form onSubmit={doRefund}>
                  <h2 style={{ fontSize: 18 }}>{t('ca.refund')}</h2>
                  <TextField
                    label={t('ca.refundAmount', { currency })}
                    inputMode="decimal"
                    required
                    value={refund.amount}
                    onChange={(e) => setRefund({ ...refund, amount: e.target.value })}
                  />
                  <SelectField
                    label={t('ca.method')}
                    options={[
                      { value: 'cash', label: t('ca.m.cash') },
                      { value: 'bank_transfer', label: t('ca.m.bank_transfer') },
                    ]}
                    value={refund.method}
                    onChange={(e) => setRefund({ ...refund, method: e.target.value })}
                  />
                  <TextField
                    label={t('ca.reason')}
                    required
                    minLength={3}
                    maxLength={300}
                    value={refund.reason}
                    onChange={(e) => setRefund({ ...refund, reason: e.target.value })}
                  />
                  <Button type="submit" disabled={busy}>
                    {t('ca.refund')}
                  </Button>
                </form>
              )}
            </Card>
          )}

          {can('canteen.collect') && unpaid.data && unpaid.data.sales.length > 0 && (
            <Card title={t('ca.unpaidSales')}>
              <p>{t('ca.unpaidHint')}</p>
              <TableRegion label={t('ca.unpaidSales')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.person')}</th>
                    <th scope="col">{t('ca.date')}</th>
                    <th scope="col">{t('ca.amount')}</th>
                    <th scope="col">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {unpaid.data.sales.map((s) => (
                    <tr key={s.id}>
                      <td>{s.holder}</td>
                      <td>{s.saleDate}</td>
                      <td>{money(s.totalMinor, currency)}</td>
                      <td style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => settle(s, 'cash')}
                        >
                          {t('ca.settleCash', { name: s.holder ?? '' })}
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => settle(s, 'wallet')}
                        >
                          {t('ca.settleWallet', { name: s.holder ?? '' })}
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            </Card>
          )}

          {today.data && (
            <Card title={t('ca.todaysSales')}>
              {today.data.sales.length === 0 ? (
                <p>{t('ca.noSales')}</p>
              ) : (
                <TableRegion label={t('ca.todaysSales')}>
                  <thead>
                    <tr>
                      <th scope="col">{t('ca.time')}</th>
                      <th scope="col">{t('ca.person')}</th>
                      <th scope="col">{t('ca.amount')}</th>
                      <th scope="col">{t('ca.payWith')}</th>
                      <th scope="col">{t('ca.status')}</th>
                      <th scope="col">{t('common.actions')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {today.data.sales.map((s) => (
                      <tr key={s.id}>
                        <td>
                          {new Date(s.soldAt).toLocaleTimeString([], {
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </td>
                        <td>{s.holder ?? t('ca.walkIn')}</td>
                        <td>{money(s.totalMinor, currency)}</td>
                        <td>{payLabel(s.payMethod)}</td>
                        <td>{saleStatusLabel(s.status)}</td>
                        <td>
                          {s.status !== 'voided' && (
                            <Button variant="secondary" disabled={busy} onClick={() => voidSale(s)}>
                              {t('ca.void', { amount: money(s.totalMinor, currency) })}
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </TableRegion>
              )}
            </Card>
          )}

          {can('canteen.collect') && (
            <Card title={t('ca.billing')}>
              <p>{t('ca.billingHint')}</p>
              <form
                onSubmit={bill}
                style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
              >
                <TextField
                  label={t('ca.through')}
                  type="date"
                  required
                  value={through}
                  onChange={(e) => setThrough(e.target.value)}
                />
                <Button type="submit" disabled={busy}>
                  {t('ca.runBilling')}
                </Button>
              </form>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}
