'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount, EXPENSE_CATEGORIES, expenseLabel, toMinor } from '../../../lib/fees';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Expense {
  id: string;
  category: string;
  amountMinor: number;
  spentOn: string;
  paidFrom: string;
  payee: string | null;
  reference: string | null;
  voided: boolean;
  voidReason: string | null;
}

const monthStart = () => `${new Date().toLocaleDateString('en-CA').slice(0, 7)}-01`;
const todayLocal = () => new Date().toLocaleDateString('en-CA');

/** Expenses, posted to the ledger; a mistake is voided by a reversal (ADR 0010 §8). */
export function ExpensesView() {
  use(browser('Finance belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('expenses.manage') && hasModule('finance');
  const [range, setRange] = useState({ from: monthStart(), to: todayLocal() });
  const list = useResource<{ expenses: Expense[]; totalMinor: number }>(
    tenant,
    allowed ? `/v1/finance/expenses?from=${range.from}&to=${range.to}` : null,
  );
  const { structure } = useStructure(tenant, allowed);
  const [form, setForm] = useState({
    category: 'utilities',
    amount: '',
    spentOn: todayLocal(),
    paidFrom: 'bank',
    payee: '',
    reference: '',
    branchId: '',
  });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const c = info?.tenant.currency ?? 'INR';

  const add = () =>
    run(
      () =>
        regionApi(tenant, '/v1/finance/expenses', {
          method: 'POST',
          body: {
            category: form.category,
            amountMinor: toMinor(form.amount),
            spentOn: form.spentOn,
            paidFrom: form.paidFrom,
            payee: form.payee || undefined,
            reference: form.reference || undefined,
            branchId: form.branchId || null,
          },
        }),
      t('finance.expenseRecorded'),
      async () => {
        setForm({ ...form, amount: '', payee: '', reference: '' });
        await list.reload();
      },
    );

  const voidIt = (e: Expense) => {
    const reason = window.prompt(t('finance.voidReason'));
    if (!reason) return;
    void run(
      () =>
        regionApi(tenant, `/v1/finance/expenses/${e.id}/void`, {
          method: 'POST',
          body: { reason },
        }),
      t('finance.expenseVoided'),
      list.reload,
    );
  };

  return (
    <PageShell title={t('finance.expenses')}>
      <p>
        <Link href="/finance">{t('finance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('finance.expenses')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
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
      {list.data && (
        <Card title={t('finance.expensesTotal', { amount: amount(list.data.totalMinor, c) })}>
          {!list.data.expenses.length && <p>{t('finance.noExpenses')}</p>}
          {!!list.data.expenses.length && (
            <div
              role="region"
              aria-label={t('finance.expenses')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('finance.expenses')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.date')}</th>
                    <th scope="col">{t('finance.categoryLabel')}</th>
                    <th scope="col">{t('fees.amount')}</th>
                    <th scope="col">{t('finance.payee')}</th>
                    <th scope="col">{t('fees.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.expenses.map((e) => (
                    <tr key={e.id}>
                      <td>{dateText(e.spentOn)}</td>
                      <td>{expenseLabel(e.category)}</td>
                      <td>
                        {e.voided ? <s>{amount(e.amountMinor, c)}</s> : amount(e.amountMinor, c)}
                        {e.voided && ` · ${t('finance.voided')}`}
                      </td>
                      <td>{e.payee ?? '—'}</td>
                      <td>
                        {!e.voided && (
                          <Button variant="secondary" disabled={busy} onClick={() => voidIt(e)}>
                            {t('finance.void')}
                            <span className="eds-sr-only">
                              {' '}
                              {expenseLabel(e.category)} {dateText(e.spentOn)}
                            </span>
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {allowed && (
        <Card title={t('finance.newExpense')}>
          <SelectField
            label={t('finance.categoryLabel')}
            value={form.category}
            onChange={(e) => setForm({ ...form, category: e.target.value })}
            options={EXPENSE_CATEGORIES.map((x) => ({ value: x, label: expenseLabel(x) }))}
          />
          <TextField
            label={t('fees.amount')}
            inputMode="decimal"
            value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
          />
          <TextField
            label={t('finance.date')}
            type="date"
            value={form.spentOn}
            max={todayLocal()}
            onChange={(e) => setForm({ ...form, spentOn: e.target.value })}
          />
          <SelectField
            label={t('finance.paidFrom')}
            value={form.paidFrom}
            onChange={(e) => setForm({ ...form, paidFrom: e.target.value })}
            options={[
              { value: 'bank', label: t('finance.bank') },
              { value: 'cash', label: t('finance.cash') },
            ]}
          />
          <SelectField
            label={t('finance.branch')}
            value={form.branchId}
            onChange={(e) => setForm({ ...form, branchId: e.target.value })}
            options={[
              { value: '', label: t('finance.wholeOrganisation') },
              ...branchOptions(structure),
            ]}
          />
          <TextField
            label={t('finance.payee')}
            value={form.payee}
            maxLength={120}
            onChange={(e) => setForm({ ...form, payee: e.target.value })}
          />
          <TextField
            label={t('fees.reference')}
            value={form.reference}
            maxLength={120}
            onChange={(e) => setForm({ ...form, reference: e.target.value })}
          />
          <Button
            disabled={busy || toMinor(form.amount) === null || !form.spentOn}
            onClick={() => void add()}
          >
            {t('finance.recordExpense')}
          </Button>
        </Card>
      )}
    </PageShell>
  );
}
