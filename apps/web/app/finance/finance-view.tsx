'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount, toMinor } from '../../lib/fees';
import { dateText, downloadFile, useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Account {
  id: string;
  key: string;
  name: string;
  type: string;
  openingMinor: number;
  debitMinor: number;
  creditMinor: number;
  closingMinor: number;
}

interface Statement {
  account: { name: string };
  openingMinor: number;
  closingMinor: number;
  lines: {
    entryId: string;
    occurredOn: string;
    memo: string;
    reversal: boolean;
    amountMinor: number;
    balanceMinor: number;
  }[];
}

const monthStart = () => `${new Date().toLocaleDateString('en-CA').slice(0, 7)}-01`;
const todayLocal = () => new Date().toLocaleDateString('en-CA');

/** The ledger: trial balance, statements, the platform balance and exports (ADR 0010 §5, §8, §10). */
export function FinanceView() {
  use(browser('Finance belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('ledger.view') && hasModule('finance');
  const [range, setRange] = useState({ from: monthStart(), to: todayLocal() });
  const [accountId, setAccountId] = useState('');
  const tb = useResource<{
    currency: string;
    accounts: Account[];
    totals: { debitMinor: number; creditMinor: number };
  }>(tenant, allowed ? `/v1/finance/trial-balance?from=${range.from}&to=${range.to}` : null);
  const st = useResource<Statement>(
    tenant,
    allowed && accountId
      ? `/v1/finance/accounts/${accountId}/statement?from=${range.from}&to=${range.to}`
      : null,
  );
  const balance = useResource<{ enabled: boolean; balanceMinor: number }>(
    tenant,
    allowed ? '/v1/finance/platform-balance' : null,
  );
  const [deposit, setDeposit] = useState({ amount: '', reference: '' });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const c = info?.tenant.currency ?? 'INR';

  const addDeposit = () =>
    run(
      () =>
        regionApi(tenant, '/v1/finance/deposits', {
          method: 'POST',
          body: { amountMinor: toMinor(deposit.amount), reference: deposit.reference },
        }),
      t('finance.depositRecorded'),
      async () => {
        setDeposit({ amount: '', reference: '' });
        await Promise.all([balance.reload(), tb.reload()]);
      },
    );

  const exportFile = (kind: string, format: string) =>
    run(() =>
      downloadFile(
        tenant,
        `/v1/finance/export?kind=${kind}&format=${format}&from=${range.from}&to=${range.to}`,
        `${kind}-${range.from}-${range.to}.${format === 'tally' ? 'xml' : format}`,
      ),
    );

  return (
    <PageShell title={t('finance.title')}>
      <nav
        aria-label={t('finance.sections')}
        style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 12 }}
      >
        <Link href="/home">{t('app.name')}</Link>
        <Link href="/fees">{t('fees.title')}</Link>
        {can('expenses.manage') && <Link href="/finance/expenses">{t('finance.expenses')}</Link>}
        {(can('payouts.create') || can('payouts.approve')) && (
          <Link href="/finance/payouts">{t('finance.payouts')}</Link>
        )}
        <Link href="/finance/reconciliation">{t('finance.reconciliation')}</Link>
      </nav>
      <h1 style={{ fontSize: 26 }}>{t('finance.title')}</h1>
      {(tenantError || tb.error) && <Alert tone="error">{tenantError ?? tb.error}</Alert>}
      {info && !allowed && (
        <Alert tone="warning">
          {hasModule('finance') ? t('common.noAccess') : t('finance.notInPlan')}
        </Alert>
      )}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {allowed && (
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
      )}

      {tb.data && (
        <Card title={t('finance.trialBalance')}>
          {!tb.data.accounts.length && <p>{t('finance.noEntries')}</p>}
          {!!tb.data.accounts.length && (
            <div
              role="region"
              aria-label={t('finance.trialBalance')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('finance.trialBalance')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.account')}</th>
                    <th scope="col">{t('finance.opening')}</th>
                    <th scope="col">{t('finance.debit')}</th>
                    <th scope="col">{t('finance.credit')}</th>
                    <th scope="col">{t('finance.closing')}</th>
                  </tr>
                </thead>
                <tbody>
                  {tb.data.accounts.map((a) => (
                    <tr key={a.id}>
                      <td>
                        {a.name}{' '}
                        <span style={{ color: 'var(--eds-color-text-muted)' }}>
                          ({t(`finance.type.${a.type as 'asset'}`)})
                        </span>
                      </td>
                      <td>{amount(a.openingMinor, c)}</td>
                      <td>{amount(a.debitMinor, c)}</td>
                      <td>{amount(a.creditMinor, c)}</td>
                      <td>{amount(a.closingMinor, c)}</td>
                    </tr>
                  ))}
                  <tr>
                    <th scope="row">{t('fees.total')}</th>
                    <td />
                    <td>
                      <strong>{amount(tb.data.totals.debitMinor, c)}</strong>
                    </td>
                    <td>
                      <strong>{amount(tb.data.totals.creditMinor, c)}</strong>
                    </td>
                    <td />
                  </tr>
                </tbody>
              </table>
            </div>
          )}
          <SelectField
            label={t('finance.statementFor')}
            value={accountId}
            onChange={(e) => setAccountId(e.target.value)}
            options={[
              { value: '', label: t('common.choose') },
              ...tb.data.accounts.map((a) => ({ value: a.id, label: a.name })),
            ]}
          />
          {st.data && (
            <div
              role="region"
              aria-label={t('finance.statement')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption>{t('finance.statementOf', { account: st.data.account.name })}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.date')}</th>
                    <th scope="col">{t('finance.memo')}</th>
                    <th scope="col">{t('fees.amount')}</th>
                    <th scope="col">{t('finance.runningBalance')}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td />
                    <td>{t('finance.opening')}</td>
                    <td />
                    <td>{amount(st.data.openingMinor, c)}</td>
                  </tr>
                  {st.data.lines.map((l, k) => (
                    <tr key={`${l.entryId}:${k}`}>
                      <td>{dateText(l.occurredOn)}</td>
                      <td>
                        {l.memo}
                        {l.reversal && ` · ${t('finance.reversal')}`}
                      </td>
                      <td>{amount(l.amountMinor, c)}</td>
                      <td>{amount(l.balanceMinor, c)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {balance.data?.enabled && (
        <Card title={t('finance.platformBalance')}>
          <p style={{ marginTop: 0 }}>
            <strong>{amount(balance.data.balanceMinor, c)}</strong>
          </p>
          <p>{t('finance.depositHint')}</p>
          {can('payouts.create') && (
            <>
              <TextField
                label={t('fees.amount')}
                inputMode="decimal"
                value={deposit.amount}
                onChange={(e) => setDeposit({ ...deposit, amount: e.target.value })}
              />
              <TextField
                label={t('finance.depositReference')}
                value={deposit.reference}
                maxLength={120}
                onChange={(e) => setDeposit({ ...deposit, reference: e.target.value })}
              />
              <Button
                disabled={busy || toMinor(deposit.amount) === null || !deposit.reference.trim()}
                onClick={() => void addDeposit()}
              >
                {t('finance.recordDeposit')}
              </Button>
            </>
          )}
        </Card>
      )}

      {allowed && can('finance.export') && (
        <Card title={t('finance.export')}>
          <p style={{ marginTop: 0 }}>{t('finance.exportHint')}</p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void exportFile('journal', 'tally')}
            >
              {t('finance.exportTally')}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void exportFile('journal', 'xlsx')}
            >
              {t('finance.exportJournal')}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void exportFile('payments', 'csv')}
            >
              {t('finance.exportPayments')}
            </Button>
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => void exportFile('expenses', 'csv')}
            >
              {t('finance.exportExpenses')}
            </Button>
          </div>
        </Card>
      )}
    </PageShell>
  );
}
