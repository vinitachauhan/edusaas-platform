'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount } from '../../../lib/fees';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

type Outcome =
  'matched' | 'recovered' | 'missing_in_records' | 'missing_at_gateway' | 'amount_mismatch';

interface Run {
  id: string;
  accountLabel: string;
  onDate: string;
  status: 'running' | 'matched' | 'discrepancies' | 'failed';
  counts: Partial<Record<Outcome, number>>;
  error: string | null;
}

interface RunDetail {
  items: {
    id: string;
    outcome: Outcome;
    kind: string;
    gatewayRef: string | null;
    ourAmountMinor: number | null;
    gatewayAmountMinor: number | null;
    feeMinor: number;
    receiptNo: string | null;
  }[];
}

const yesterday = () => new Date(Date.now() - 86_400_000).toLocaleDateString('en-CA');

/** Nightly comparison of each gateway's settlement report with our records (ADR 0010 §7). */
export function ReconciliationView() {
  use(browser('Finance belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('ledger.view') && hasModule('finance');
  const runs = useResource<{
    accounts: { id: string; label: string; status: string }[];
    runs: Run[];
  }>(tenant, allowed ? '/v1/finance/reconciliation' : null);
  const [open, setOpen] = useState<string | null>(null);
  const detail = useResource<RunDetail>(tenant, open ? `/v1/finance/reconciliation/${open}` : null);
  const [form, setForm] = useState({ accountId: '', date: yesterday() });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const c = info?.tenant.currency ?? 'INR';

  const runNow = () =>
    run(
      () =>
        regionApi<{ runId: string }>(tenant, '/v1/finance/reconciliation', {
          method: 'POST',
          body: form,
        }),
      t('finance.reconciled'),
      async (r) => {
        await runs.reload();
        setOpen(r.runId);
      },
    );

  const counts = (r: Run) =>
    Object.entries(r.counts)
      .map(([k, v]) => `${t(`finance.outcome.${k as Outcome}`)} ${v}`)
      .join(' · ') || '—';

  return (
    <PageShell title={t('finance.reconciliation')}>
      <p>
        <Link href="/finance">{t('finance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('finance.reconciliation')}</h1>
      <p>{t('finance.reconciliationIntro')}</p>
      {(tenantError || runs.error || detail.error) && (
        <Alert tone="error">{tenantError ?? runs.error ?? detail.error}</Alert>
      )}
      {info && !allowed && (
        <Alert tone="warning">
          {hasModule('finance') ? t('common.noAccess') : t('finance.notInPlan')}
        </Alert>
      )}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {runs.data && (
        <Card title={t('finance.runNow')}>
          {!runs.data.accounts.length && <p>{t('finance.noGatewayAccounts')}</p>}
          {!!runs.data.accounts.length && (
            <>
              <SelectField
                label={t('finance.gatewayAccount')}
                value={form.accountId}
                onChange={(e) => setForm({ ...form, accountId: e.target.value })}
                options={[
                  { value: '', label: t('common.choose') },
                  ...runs.data.accounts.map((a) => ({ value: a.id, label: a.label })),
                ]}
              />
              <TextField
                label={t('finance.settlementDate')}
                type="date"
                value={form.date}
                onChange={(e) => setForm({ ...form, date: e.target.value })}
              />
              <Button
                disabled={busy || !form.accountId || !form.date}
                onClick={() => void runNow()}
              >
                {t('finance.reconcile')}
              </Button>
            </>
          )}
        </Card>
      )}

      {runs.data && (
        <Card title={t('finance.runs')}>
          {!runs.data.runs.length && <p>{t('finance.noRuns')}</p>}
          {!!runs.data.runs.length && (
            <div
              role="region"
              aria-label={t('finance.runs')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('finance.runs')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.settlementDate')}</th>
                    <th scope="col">{t('finance.gatewayAccount')}</th>
                    <th scope="col">{t('fees.statusLabel')}</th>
                    <th scope="col">{t('finance.counts')}</th>
                    <th scope="col">{t('fees.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {runs.data.runs.map((r) => (
                    <tr key={r.id}>
                      <td>{dateText(r.onDate)}</td>
                      <td>{r.accountLabel}</td>
                      <td>
                        {t(`finance.runStatus.${r.status}`)}
                        {r.error && ` · ${r.error}`}
                      </td>
                      <td>{counts(r)}</td>
                      <td>
                        <Button variant="secondary" onClick={() => setOpen(r.id)}>
                          {t('finance.showItems')}
                          <span className="eds-sr-only">
                            {' '}
                            {r.accountLabel} {dateText(r.onDate)}
                          </span>
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {open && detail.data && (
        <Card title={t('finance.items')}>
          {!detail.data.items.length && <p>{t('finance.noItems')}</p>}
          {!!detail.data.items.length && (
            <div
              role="region"
              aria-label={t('finance.items')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('finance.items')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.outcomeLabel')}</th>
                    <th scope="col">{t('finance.kind')}</th>
                    <th scope="col">{t('finance.gatewayRef')}</th>
                    <th scope="col">{t('finance.ours')}</th>
                    <th scope="col">{t('finance.theirs')}</th>
                    <th scope="col">{t('fees.receipt')}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.data.items.map((i) => (
                    <tr key={i.id}>
                      <td>{t(`finance.outcome.${i.outcome}`)}</td>
                      <td>{t(`finance.txn.${i.kind as 'payment'}`)}</td>
                      <td>
                        <code>{i.gatewayRef ?? '—'}</code>
                      </td>
                      <td>{amount(i.ourAmountMinor, c)}</td>
                      <td>{amount(i.gatewayAmountMinor, c)}</td>
                      <td>{i.receiptNo ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </PageShell>
  );
}
