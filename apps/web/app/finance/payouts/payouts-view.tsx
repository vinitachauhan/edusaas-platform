'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { amount, modeLabel, PAYOUT_PURPOSES, purposeLabel, toMinor } from '../../../lib/fees';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Payout {
  id: string;
  purpose: string;
  payeeName: string;
  amountMinor: number;
  mode: string;
  status: 'pending_approval' | 'rejected' | 'processing' | 'paid' | 'failed';
  failureReason: string | null;
  createdAt: string;
  mine: boolean;
  canDecide: boolean;
}

/** Payouts: requested by one person, approved by another (ADR 0010 §8). */
export function PayoutsView() {
  use(browser('Finance belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed =
    !!info && (can('payouts.create') || can('payouts.approve')) && hasModule('finance');
  const list = useResource<{ platformMode: boolean; balanceMinor: number; payouts: Payout[] }>(
    tenant,
    allowed && can('ledger.view') ? '/v1/finance/payouts' : null,
  );
  const { structure } = useStructure(tenant, allowed);
  const [form, setForm] = useState({
    purpose: 'vendor',
    payeeName: '',
    payeeAccount: '',
    amount: '',
    mode: 'bypass',
    reference: '',
    branchId: '',
  });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const c = info?.tenant.currency ?? 'INR';

  const create = () =>
    run(
      () =>
        regionApi(tenant, '/v1/finance/payouts', {
          method: 'POST',
          body: {
            purpose: form.purpose,
            payeeName: form.payeeName,
            payeeAccount: form.payeeAccount || undefined,
            amountMinor: toMinor(form.amount),
            mode: form.mode,
            reference: form.reference || undefined,
            branchId: form.branchId || null,
          },
        }),
      t('finance.payoutRequested'),
      async () => {
        setForm({ ...form, payeeName: '', payeeAccount: '', amount: '', reference: '' });
        await list.reload();
      },
    );

  const approve = (p: Payout) =>
    run(
      () => regionApi(tenant, `/v1/finance/payouts/${p.id}/approve`, { method: 'POST', body: {} }),
      t('finance.payoutApproved'),
      list.reload,
    );
  const reject = (p: Payout) => {
    const reason = window.prompt(t('finance.rejectReason'));
    if (!reason) return;
    void run(
      () =>
        regionApi(tenant, `/v1/finance/payouts/${p.id}/reject`, {
          method: 'POST',
          body: { reason },
        }),
      t('finance.payoutRejected'),
      list.reload,
    );
  };

  return (
    <PageShell title={t('finance.payouts')}>
      <p>
        <Link href="/finance">{t('finance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('finance.payouts')}</h1>
      <p>{t('finance.payoutsIntro')}</p>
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
      {list.data?.platformMode && (
        <p>{t('finance.balanceNow', { amount: amount(list.data.balanceMinor, c) })}</p>
      )}

      {list.data && (
        <Card title={t('finance.payouts')}>
          {!list.data.payouts.length && <p>{t('finance.noPayouts')}</p>}
          {!!list.data.payouts.length && (
            <div
              role="region"
              aria-label={t('finance.payouts')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table className="eds-table">
                <caption className="eds-sr-only">{t('finance.payouts')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('finance.date')}</th>
                    <th scope="col">{t('finance.payee')}</th>
                    <th scope="col">{t('finance.purposeLabel')}</th>
                    <th scope="col">{t('fees.amount')}</th>
                    <th scope="col">{t('fees.statusLabel')}</th>
                    <th scope="col">{t('fees.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.payouts.map((p) => (
                    <tr key={p.id}>
                      <td>{dateText(p.createdAt)}</td>
                      <td>{p.payeeName}</td>
                      <td>
                        {purposeLabel(p.purpose)} · {modeLabel(p.mode)}
                      </td>
                      <td>{amount(p.amountMinor, c)}</td>
                      <td>
                        {t(`finance.payoutStatus.${p.status}`)}
                        {p.failureReason && ` · ${p.failureReason}`}
                        {p.status === 'pending_approval' &&
                          p.mine &&
                          ` · ${t('finance.awaitingOther')}`}
                      </td>
                      <td>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {p.canDecide && (
                            <>
                              <Button disabled={busy} onClick={() => void approve(p)}>
                                {t('fees.approve')}
                                <span className="eds-sr-only"> {p.payeeName}</span>
                              </Button>
                              <Button variant="secondary" disabled={busy} onClick={() => reject(p)}>
                                {t('fees.reject')}
                                <span className="eds-sr-only"> {p.payeeName}</span>
                              </Button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {allowed && can('payouts.create') && (
        <Card title={t('finance.newPayout')}>
          <SelectField
            label={t('finance.purposeLabel')}
            value={form.purpose}
            onChange={(e) => setForm({ ...form, purpose: e.target.value })}
            options={PAYOUT_PURPOSES.map((x) => ({ value: x, label: purposeLabel(x) }))}
          />
          <TextField
            label={t('finance.payee')}
            value={form.payeeName}
            maxLength={120}
            onChange={(e) => setForm({ ...form, payeeName: e.target.value })}
          />
          <TextField
            label={t('fees.amount')}
            inputMode="decimal"
            value={form.amount}
            onChange={(e) => setForm({ ...form, amount: e.target.value })}
          />
          {list.data?.platformMode && (
            <SelectField
              label={t('finance.payFrom')}
              value={form.mode}
              onChange={(e) => setForm({ ...form, mode: e.target.value })}
              options={[
                { value: 'bypass', label: t('finance.payFromBank') },
                { value: 'platform', label: t('finance.payFromPlatform') },
              ]}
            />
          )}
          {form.mode === 'platform' && (
            <TextField
              label={t('finance.payeeAccount')}
              value={form.payeeAccount}
              maxLength={120}
              onChange={(e) => setForm({ ...form, payeeAccount: e.target.value })}
              hint={t('finance.payeeAccountHint')}
            />
          )}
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
            label={t('fees.reference')}
            value={form.reference}
            maxLength={120}
            onChange={(e) => setForm({ ...form, reference: e.target.value })}
          />
          <Button
            disabled={
              busy ||
              !form.payeeName.trim() ||
              toMinor(form.amount) === null ||
              (form.mode === 'platform' && !form.payeeAccount.trim())
            }
            onClick={() => void create()}
          >
            {t('finance.requestPayout')}
          </Button>
        </Card>
      )}
    </PageShell>
  );
}
