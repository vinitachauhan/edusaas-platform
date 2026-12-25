'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { GST_STATES } from '@edusaas/billing';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import { day, money } from '../../../lib/money';
import { currentTenant, regionApi } from '../../../lib/tenant';

interface Party {
  legalName: string;
  address: string;
  gstin?: string | null;
  stateCode?: string | null;
  country: string;
  lutArn?: string | null;
  taxId?: string | null;
}

interface Invoice {
  id: string;
  number: string | null;
  kind: string;
  status: string;
  currency: string;
  fxRate: string;
  fxRateDate: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  regime: string;
  placeOfSupply: string | null;
  sac: string | null;
  supplier: Party;
  customer: Party;
  notes: string[];
  lines: Array<{ description: string; quantity: number; unitMinor: string; amountMinor: string }>;
  taxes: Array<{ kind: string; rateBp: number; amountMinor: string; label: string }>;
  subtotalMinor: string;
  discountMinor: string;
  taxableMinor: string;
  totalMinor: string;
  amountPaidMinor: string;
  amountCreditedMinor: string;
  amountDueMinor: string;
  issuedAt: string | null;
  dueAt: string | null;
  paidAt: string | null;
  creditNotes: Array<{
    id: string;
    number: string;
    reason: string;
    totalMinor: string;
    issuedAt: string;
  }>;
}

const cell = { padding: '6px 8px', borderBottom: '1px solid var(--eds-color-border)' } as const;

/** A tax invoice laid out for printing or saving as PDF from the browser. */
export function InvoiceView() {
  const id = useSearchParams().get('id') ?? '';
  use(browser('The invoice is loaded for the organisation open in this tab.'));
  const [tenant] = useState(currentTenant);
  const [inv, setInv] = useState<Invoice | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant || !id) return;
    regionApi<Invoice>(tenant, `/v1/billing/invoices/${encodeURIComponent(id)}`)
      .then(setInv)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant, id]);

  if (!tenant) return <Alert>{t('home.noSelection')}</Alert>;
  if (error) return <Alert tone="error">{error}</Alert>;
  if (!inv) return <p>{t('common.loading')}</p>;
  const gst = inv.regime === 'gst_in' || inv.regime === 'export_lut';
  const party = (p: Party) => (
    <>
      <strong>{p.legalName}</strong>
      <br />
      <span style={{ whiteSpace: 'pre-line' }}>{p.address}</span>
      {p.gstin && (
        <>
          <br />
          {t('invoice.gstin', { gstin: p.gstin })}
        </>
      )}
      {p.stateCode && GST_STATES[p.stateCode] && (
        <>
          <br />
          {t('invoice.state', { state: GST_STATES[p.stateCode]!, code: p.stateCode })}
        </>
      )}
      {p.taxId && (
        <>
          <br />
          {t('invoice.taxId', { id: p.taxId })}
        </>
      )}
    </>
  );

  return (
    <article style={{ maxWidth: 820, margin: '0 auto' }}>
      <p className="no-print" style={{ display: 'flex', gap: 16, alignItems: 'center' }}>
        <Link href="/billing">{t('invoice.back')}</Link>
        <Button variant="secondary" onClick={() => window.print()}>
          {t('invoice.print')}
        </Button>
      </p>
      <style>
        {'@media print { .no-print { display: none !important; } body { background: #fff; } }'}
      </style>
      <header
        style={{ display: 'flex', justifyContent: 'space-between', gap: 24, flexWrap: 'wrap' }}
      >
        <div>
          <h1 style={{ fontSize: 24, margin: '0 0 4px' }}>
            {gst ? t('invoice.title.tax') : t('invoice.title')}
          </h1>
          <p style={{ margin: 0 }}>
            {t('invoice.number', { number: inv.number ?? t('billing.invoices.draft') })}
            <br />
            {t('invoice.date', { date: day(inv.issuedAt) })}
            {inv.periodStart && (
              <>
                <br />
                {t('invoice.period', { from: day(inv.periodStart), to: day(inv.periodEnd) })}
              </>
            )}
          </p>
        </div>
        <p style={{ margin: 0, fontWeight: 700 }}>
          {t(`billing.invoice.status.${inv.status}` as MessageKey)}
        </p>
      </header>
      <section
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
          gap: 24,
          margin: '24px 0',
        }}
      >
        <div>
          <h2 style={{ fontSize: 15, margin: '0 0 4px' }}>{t('invoice.from')}</h2>
          {party(inv.supplier)}
        </div>
        <div>
          <h2 style={{ fontSize: 15, margin: '0 0 4px' }}>{t('invoice.to')}</h2>
          {party(inv.customer)}
        </div>
      </section>
      {gst && (
        <p>
          {inv.placeOfSupply &&
            t('invoice.pos', {
              state: GST_STATES[inv.placeOfSupply] ?? inv.placeOfSupply,
              code: inv.placeOfSupply,
            })}
          {inv.sac && (
            <>
              {' · '}
              {t('invoice.sac', { sac: inv.sac })}
            </>
          )}
        </p>
      )}
      <table style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead>
          <tr>
            <th scope="col" style={{ ...cell, textAlign: 'left' }}>
              {t('invoice.description')}
            </th>
            <th scope="col" style={{ ...cell, textAlign: 'right' }}>
              {t('invoice.qty')}
            </th>
            <th scope="col" style={{ ...cell, textAlign: 'right' }}>
              {t('invoice.rate')}
            </th>
            <th scope="col" style={{ ...cell, textAlign: 'right' }}>
              {t('invoice.amount')}
            </th>
          </tr>
        </thead>
        <tbody>
          {inv.lines.map((l, i) => (
            <tr key={i}>
              <td style={cell}>{l.description}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{l.quantity}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{money(l.unitMinor, inv.currency)}</td>
              <td style={{ ...cell, textAlign: 'right' }}>{money(l.amountMinor, inv.currency)}</td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row" colSpan={3} style={{ ...cell, textAlign: 'right' }}>
              {t('invoice.taxable')}
            </th>
            <td style={{ ...cell, textAlign: 'right' }}>{money(inv.taxableMinor, inv.currency)}</td>
          </tr>
          {inv.taxes.map((tx, i) => (
            <tr key={i}>
              <th scope="row" colSpan={3} style={{ ...cell, textAlign: 'right', fontWeight: 400 }}>
                {tx.label}
              </th>
              <td style={{ ...cell, textAlign: 'right' }}>{money(tx.amountMinor, inv.currency)}</td>
            </tr>
          ))}
          <tr>
            <th scope="row" colSpan={3} style={{ ...cell, textAlign: 'right' }}>
              {t('invoice.total')}
            </th>
            <td style={{ ...cell, textAlign: 'right', fontWeight: 700 }}>
              {money(inv.totalMinor, inv.currency)}
            </td>
          </tr>
          {inv.status !== 'paid' && inv.amountDueMinor !== '0' && (
            <tr>
              <th scope="row" colSpan={3} style={{ ...cell, textAlign: 'right' }}>
                {t('invoice.due')}
              </th>
              <td style={{ ...cell, textAlign: 'right' }}>
                {money(inv.amountDueMinor, inv.currency)}
              </td>
            </tr>
          )}
        </tfoot>
      </table>
      {inv.currency !== 'USD' && inv.fxRateDate && (
        <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
          {t('invoice.fx', { rate: inv.fxRate, date: inv.fxRateDate, currency: inv.currency })}
        </p>
      )}
      {inv.notes.map((n, i) => (
        <p key={i} style={{ fontSize: 14 }}>
          {n}
        </p>
      ))}
      {inv.paidAt && <p>{t('invoice.paidOn', { date: day(inv.paidAt) })}</p>}
      {inv.creditNotes.length > 0 && (
        <section>
          <h2 style={{ fontSize: 17 }}>{t('invoice.creditNotes')}</h2>
          <ul>
            {inv.creditNotes.map((c) => (
              <li key={c.id}>
                {c.number} · {day(c.issuedAt)} · {money(c.totalMinor, inv.currency)} · {c.reason}
              </li>
            ))}
          </ul>
        </section>
      )}
      <p style={{ fontSize: 13, color: 'var(--eds-color-text-muted)' }}>{t('invoice.computer')}</p>
    </article>
  );
}
