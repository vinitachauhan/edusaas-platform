'use client';

import type { ReactNode } from 'react';
import { t } from '@edusaas/i18n';
import { Button, Card } from '@edusaas/ui';
import {
  amount,
  type Invoice,
  invoiceStatusLabel,
  methodLabel,
  modeLabel,
  type Payment,
  type StudentFees,
} from '../lib/fees';
import { dateText } from '../lib/org';

/**
 * A student's invoices and payments, the same for staff and families; staff pass the
 * actions they may take. Wide tables scroll inside a focusable, labelled region.
 */
export function FeeTables({
  fees,
  onReceipt,
  busy,
  invoiceActions,
  paymentActions,
}: {
  fees: StudentFees;
  onReceipt: (p: Payment) => void;
  busy: boolean;
  invoiceActions?: (i: Invoice) => ReactNode;
  paymentActions?: (p: Payment) => ReactNode;
}) {
  const c = fees.currency;
  return (
    <>
      <Card title={t('fees.dues')}>
        <p style={{ marginTop: 0 }}>
          <strong>
            {t('fees.outstanding', { amount: amount(fees.totals.outstandingMinor, c) })}
          </strong>
          {fees.totals.overdueMinor > 0 &&
            ` · ${t('fees.overdueAmount', { amount: amount(fees.totals.overdueMinor, c) })}`}
        </p>
        {!fees.invoices.length && <p>{t('fees.noInvoices')}</p>}
        {!!fees.invoices.length && (
          <div role="region" aria-label={t('fees.dues')} tabIndex={0} style={{ overflowX: 'auto' }}>
            <table className="eds-table">
              <caption className="eds-sr-only">{t('fees.dues')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('fees.invoice')}</th>
                  <th scope="col">{t('fees.dueOn')}</th>
                  <th scope="col">{t('fees.amount')}</th>
                  <th scope="col">{t('fees.concession')}</th>
                  <th scope="col">{t('fees.fine')}</th>
                  <th scope="col">{t('fees.paid')}</th>
                  <th scope="col">{t('fees.balance')}</th>
                  <th scope="col">{t('fees.statusLabel')}</th>
                  {invoiceActions && <th scope="col">{t('fees.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {fees.invoices.map((i) => (
                  <tr key={i.id}>
                    <td>{i.title}</td>
                    <td>{dateText(i.dueOn)}</td>
                    <td>{amount(i.grossMinor, c)}</td>
                    <td>{i.concessionMinor ? amount(i.concessionMinor, c) : '—'}</td>
                    <td>{i.fineMinor ? amount(i.fineMinor, c) : '—'}</td>
                    <td>{amount(i.paidMinor, c)}</td>
                    <td>{amount(i.outstandingMinor, c)}</td>
                    <td>
                      {invoiceStatusLabel(i.status)}
                      {i.overdue && ` · ${t('fees.overdue')}`}
                    </td>
                    {invoiceActions && (
                      <td>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {invoiceActions(i)}
                        </div>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Card title={t('fees.payments')}>
        {!fees.payments.length && <p>{t('fees.noPayments')}</p>}
        {!!fees.payments.length && (
          <div
            role="region"
            aria-label={t('fees.payments')}
            tabIndex={0}
            style={{ overflowX: 'auto' }}
          >
            <table className="eds-table">
              <caption className="eds-sr-only">{t('fees.payments')}</caption>
              <thead>
                <tr>
                  <th scope="col">{t('fees.receipt')}</th>
                  <th scope="col">{t('fees.paidOn')}</th>
                  <th scope="col">{t('fees.amount')}</th>
                  <th scope="col">{t('fees.methodLabel')}</th>
                  <th scope="col">{t('fees.statusLabel')}</th>
                  <th scope="col">{t('fees.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {fees.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{p.receiptNo}</td>
                    <td>{dateText(p.paidOn)}</td>
                    <td>
                      {amount(p.amountMinor, c)}
                      {p.refundedMinor > 0 &&
                        ` (${t('fees.refundedAmount', { amount: amount(p.refundedMinor, c) })})`}
                    </td>
                    <td>
                      {methodLabel(p.method)}
                      {p.mode === 'platform' && ` · ${modeLabel(p.mode)}`}
                    </td>
                    <td>{p.status === 'bounced' ? t('fees.bouncedStatus') : t('fees.received')}</td>
                    <td>
                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        <Button variant="secondary" disabled={busy} onClick={() => onReceipt(p)}>
                          {t('fees.downloadReceipt')}
                          <span className="eds-sr-only"> {p.receiptNo}</span>
                        </Button>
                        {paymentActions?.(p)}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}
