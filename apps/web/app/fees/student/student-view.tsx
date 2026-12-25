'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { FeeTables } from '../../../components/fee-tables';
import {
  amount,
  MANUAL_METHODS,
  methodLabel,
  newKey,
  type Payment,
  type StudentFees,
  toMinor,
} from '../../../lib/fees';
import { downloadFile, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

/** One student's dues and payments, and the fee counter (ADR 0010 §3–4). */
export function StudentFeesView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.view');
  const d = useResource<StudentFees>(tenant, allowed && id ? `/v1/fees/students/${id}` : null);
  const heads = useResource<{ heads: { id: string; name: string; archived: boolean }[] }>(
    tenant,
    d.data?.can.manage ? '/v1/fees/heads' : null,
  );
  const [pay, setPay] = useState({
    amount: '',
    method: 'cash',
    reference: '',
    paidOn: '',
    note: '',
    key: newKey('pay'),
  });
  const [refund, setRefund] = useState<{
    payment: Payment;
    amount: string;
    method: string;
    reason: string;
    key: string;
  } | null>(null);
  const [charge, setCharge] = useState({ headId: '', title: '', amount: '', dueOn: '' });
  const [receipt, setReceipt] = useState<string | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const s = d.data;
  const currency = s?.currency ?? 'INR';

  const collect = () =>
    run(
      () =>
        regionApi<{ receiptNo: string; paymentId: string }>(
          tenant,
          `/v1/fees/students/${id}/payments`,
          {
            method: 'POST',
            body: {
              amountMinor: toMinor(pay.amount),
              method: pay.method,
              reference: pay.reference || undefined,
              paidOn: pay.paidOn || undefined,
              note: pay.note || undefined,
              idempotencyKey: pay.key,
            },
          },
        ),
      undefined,
      async (r) => {
        setReceipt(t('fees.recorded', { receipt: r.receiptNo }));
        setPay({
          amount: '',
          method: 'cash',
          reference: '',
          paidOn: '',
          note: '',
          key: newKey('pay'),
        });
        await d.reload();
      },
    );

  const download = (p: Payment) =>
    run(() =>
      downloadFile(
        tenant,
        `/v1/fees/payments/${p.id}/receipt`,
        `${p.receiptNo.replace(/\//g, '-')}.pdf`,
      ),
    );

  const doRefund = () =>
    refund &&
    run(
      () =>
        regionApi(tenant, `/v1/fees/payments/${refund.payment.id}/refunds`, {
          method: 'POST',
          body: {
            amountMinor: toMinor(refund.amount),
            method: refund.method,
            reason: refund.reason,
            idempotencyKey: refund.key,
          },
        }),
      t('fees.refunded'),
      async () => {
        setRefund(null);
        await d.reload();
      },
    );

  const bounce = (p: Payment) => {
    if (!window.confirm(t('fees.bounceConfirm', { receipt: p.receiptNo }))) return;
    void run(
      () =>
        regionApi(tenant, `/v1/fees/payments/${p.id}/bounce`, {
          method: 'POST',
          body: { chargeMinor: 0 },
        }),
      t('fees.bounced'),
      d.reload,
    );
  };

  const waive = (invoiceId: string, fineMinor: number) => {
    const reason = window.prompt(t('fees.waiveReason'));
    if (!reason) return;
    void run(
      () =>
        regionApi(tenant, `/v1/fees/invoices/${invoiceId}/waive-fine`, {
          method: 'POST',
          body: { amountMinor: fineMinor, reason },
        }),
      t('fees.fineWaived'),
      d.reload,
    );
  };

  const cancel = (invoiceId: string) => {
    const reason = window.prompt(t('fees.cancelReason'));
    if (!reason) return;
    void run(
      () =>
        regionApi(tenant, `/v1/fees/invoices/${invoiceId}/cancel`, {
          method: 'POST',
          body: { reason },
        }),
      t('fees.invoiceCancelled'),
      d.reload,
    );
  };

  const addCharge = () =>
    run(
      () =>
        regionApi(tenant, `/v1/fees/students/${id}/invoices`, {
          method: 'POST',
          body: {
            headId: charge.headId,
            title: charge.title,
            amountMinor: toMinor(charge.amount),
            dueOn: charge.dueOn,
          },
        }),
      t('fees.chargeAdded'),
      async () => {
        setCharge({ headId: '', title: '', amount: '', dueOn: '' });
        await d.reload();
      },
    );

  const applyAdvance = () =>
    run(
      () =>
        regionApi(tenant, `/v1/fees/students/${id}/apply-advance`, { method: 'POST', body: {} }),
      t('fees.advanceApplied'),
      d.reload,
    );

  const needsRef = pay.method === 'cheque' || pay.method === 'bank_transfer';

  return (
    <PageShell title={s ? t('fees.studentTitle', { name: s.student.name }) : t('fees.title')}>
      <p style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Link href="/fees">{t('fees.title')}</Link>
        {id && <Link href={`/students/view?id=${id}`}>{t('fees.profile')}</Link>}
      </p>
      {(tenantError || d.error) && <Alert tone="error">{tenantError ?? d.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      <div role="status" aria-live="polite">
        {(receipt ?? notice) && <Alert tone="success">{receipt ?? notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {s && (
        <>
          <h1 style={{ fontSize: 26, marginBottom: 4 }}>{s.student.name}</h1>
          <p style={{ marginTop: 0 }}>
            {s.student.groupName}
            {s.student.admissionNo && ` · ${t('fees.admissionNo', { no: s.student.admissionNo })}`}
          </p>
          <FeeTables
            fees={s}
            onReceipt={download}
            busy={busy}
            invoiceActions={(i) => (
              <>
                {s.can.collect && i.fineMinor > 0 && i.outstandingMinor > 0 && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => waive(i.id, i.fineMinor)}
                  >
                    {t('fees.waiveFine')}
                    <span className="eds-sr-only"> {i.title}</span>
                  </Button>
                )}
                {s.can.manage && i.paidMinor === 0 && i.status !== 'cancelled' && (
                  <Button variant="secondary" disabled={busy} onClick={() => cancel(i.id)}>
                    {t('fees.cancelInvoice')}
                    <span className="eds-sr-only"> {i.title}</span>
                  </Button>
                )}
              </>
            )}
            paymentActions={(p) => (
              <>
                {s.can.refund && p.status === 'succeeded' && p.refundedMinor < p.amountMinor && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() =>
                      setRefund({
                        payment: p,
                        amount: '',
                        method: p.online ? 'gateway' : 'manual',
                        reason: '',
                        key: newKey('refund'),
                      })
                    }
                  >
                    {t('fees.refund')}
                    <span className="eds-sr-only"> {p.receiptNo}</span>
                  </Button>
                )}
                {s.can.collect &&
                  p.method === 'cheque' &&
                  p.status === 'succeeded' &&
                  p.refundedMinor === 0 && (
                    <Button variant="secondary" disabled={busy} onClick={() => bounce(p)}>
                      {t('fees.bounce')}
                      <span className="eds-sr-only"> {p.receiptNo}</span>
                    </Button>
                  )}
              </>
            )}
          />

          {refund && (
            <Card title={t('fees.refundOf', { receipt: refund.payment.receiptNo })}>
              <TextField
                label={t('fees.amount')}
                inputMode="decimal"
                value={refund.amount}
                onChange={(e) => setRefund({ ...refund, amount: e.target.value })}
              />
              <SelectField
                label={t('fees.refundMethod')}
                value={refund.method}
                onChange={(e) => setRefund({ ...refund, method: e.target.value })}
                options={[
                  ...(refund.payment.online
                    ? [{ value: 'gateway', label: t('fees.refundGateway') }]
                    : []),
                  { value: 'manual', label: t('fees.refundManual') },
                ]}
              />
              <TextField
                label={t('fees.reason')}
                value={refund.reason}
                maxLength={300}
                onChange={(e) => setRefund({ ...refund, reason: e.target.value })}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <Button
                  disabled={busy || toMinor(refund.amount) === null || !refund.reason.trim()}
                  onClick={() => void doRefund()}
                >
                  {t('fees.confirmRefund')}
                </Button>
                <Button variant="secondary" onClick={() => setRefund(null)}>
                  {t('common.cancel')}
                </Button>
              </div>
            </Card>
          )}

          {s.can.collect && (
            <Card title={t('fees.collect')}>
              <p style={{ marginTop: 0 }}>
                {t('fees.dueNow', { amount: amount(s.totals.outstandingMinor, currency) })}
                {s.totals.advanceMinor > 0 &&
                  ` · ${t('fees.advanceHeld', { amount: amount(s.totals.advanceMinor, currency) })}`}
              </p>
              {s.totals.advanceMinor > 0 && s.totals.outstandingMinor > 0 && (
                <p>
                  <Button variant="secondary" disabled={busy} onClick={() => void applyAdvance()}>
                    {t('fees.useAdvance')}
                  </Button>
                </p>
              )}
              <TextField
                label={t('fees.amount')}
                inputMode="decimal"
                value={pay.amount}
                onChange={(e) => setPay({ ...pay, amount: e.target.value })}
                hint={t('fees.allocationHint')}
              />
              <SelectField
                label={t('fees.methodLabel')}
                value={pay.method}
                onChange={(e) => setPay({ ...pay, method: e.target.value })}
                options={MANUAL_METHODS.map((m) => ({ value: m, label: methodLabel(m) }))}
              />
              <TextField
                label={needsRef ? t('fees.referenceRequired') : t('fees.reference')}
                value={pay.reference}
                maxLength={120}
                onChange={(e) => setPay({ ...pay, reference: e.target.value })}
              />
              <TextField
                label={t('fees.paidOn')}
                type="date"
                value={pay.paidOn}
                max={s.today}
                onChange={(e) => setPay({ ...pay, paidOn: e.target.value })}
                hint={t('fees.paidOnHint')}
              />
              <TextField
                label={t('fees.note')}
                value={pay.note}
                maxLength={300}
                onChange={(e) => setPay({ ...pay, note: e.target.value })}
              />
              <Button
                disabled={
                  busy || toMinor(pay.amount) === null || (needsRef && !pay.reference.trim())
                }
                onClick={() => void collect()}
              >
                {t('fees.recordPayment')}
              </Button>
            </Card>
          )}

          {s.can.manage && heads.data && (
            <Card title={t('fees.addCharge')}>
              <SelectField
                label={t('fees.head')}
                value={charge.headId}
                onChange={(e) => setCharge({ ...charge, headId: e.target.value })}
                options={[
                  { value: '', label: t('common.choose') },
                  ...heads.data.heads
                    .filter((h) => !h.archived)
                    .map((h) => ({ value: h.id, label: h.name })),
                ]}
              />
              <TextField
                label={t('fees.chargeTitle')}
                value={charge.title}
                maxLength={120}
                onChange={(e) => setCharge({ ...charge, title: e.target.value })}
              />
              <TextField
                label={t('fees.amount')}
                inputMode="decimal"
                value={charge.amount}
                onChange={(e) => setCharge({ ...charge, amount: e.target.value })}
              />
              <TextField
                label={t('fees.dueOn')}
                type="date"
                value={charge.dueOn}
                onChange={(e) => setCharge({ ...charge, dueOn: e.target.value })}
              />
              <Button
                variant="secondary"
                disabled={
                  busy ||
                  !charge.headId ||
                  !charge.title.trim() ||
                  toMinor(charge.amount) === null ||
                  !charge.dueOn
                }
                onClick={() => void addCharge()}
              >
                {t('fees.addChargeButton')}
              </Button>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}
