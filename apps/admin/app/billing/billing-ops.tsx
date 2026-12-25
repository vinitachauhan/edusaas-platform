'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { CONTROL_URL, cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { day, money } from '../../lib/money';
import { useStaff, when } from '../../lib/staff';

interface InvoiceRow {
  id: string;
  tenant_id: string;
  tenant_name: string | null;
  number: string | null;
  kind: string;
  status: string;
  currency: string;
  total_minor: string;
  usd_total_minor: string;
  issued_at: string | null;
  paid_at: string | null;
}
interface InvoiceDetail {
  id: string;
  number: string | null;
  status: string;
  currency: string;
  fxRate: string;
  fxRateDate: string | null;
  placeOfSupply: string | null;
  regime: string;
  customer: { legalName: string; gstin?: string | null };
  taxableMinor: string;
  totalMinor: string;
  amountPaidMinor: string;
  amountCreditedMinor: string;
  taxes: Array<{ label: string; amountMinor: string }>;
  creditNotes: Array<{
    id: string;
    number: string;
    reason: string;
    totalMinor: string;
    status: string;
    refundRef: string | null;
  }>;
  payments: Array<{
    id: string;
    gateway: string;
    status: string;
    amountMinor: string;
    method: string | null;
    failureReason: string | null;
    createdAt: string;
  }>;
}
interface Failed {
  tenantId: string;
  name: string;
  region: string;
  state: string;
  pastDueSince: string | null;
  nextRetryAt: string | null;
  invoice: {
    id: string;
    number: string | null;
    currency: string;
    dueMinor: string;
    attempts: number;
  } | null;
  lastFailure: { reason: string | null; at: string; method: string | null } | null;
}
interface Entity {
  key: string;
  legalName: string;
  address: string;
  country: string;
  stateCode: string | null;
  gstin: string | null;
  lutArn: string | null;
  taxId: string | null;
  sacCode: string;
  invoicePrefix: string;
  creditNotePrefix: string;
}

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Finance: invoices and credit notes, the failed-payment queue, the GST report and the invoicing entities. */
export function BillingOps() {
  const { can } = useStaff();
  const [status, setStatus] = useState('');
  const [invoices, setInvoices] = useState<InvoiceRow[] | null>(null);
  const [failed, setFailed] = useState<Failed[]>([]);
  const [entities, setEntities] = useState<Entity[]>([]);
  const [open, setOpen] = useState<InvoiceDetail | null>(null);
  const [problems, setProblems] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [from, setFrom] = useState(() => iso(new Date(Date.now() - 30 * 86_400_000)));
  const [to, setTo] = useState(() => iso(new Date()));

  const load = useCallback(() => {
    return Promise.all([
      cp<InvoiceRow[]>(`/v1/billing/invoices${status ? `?status=${status}` : ''}`),
      cp<Failed[]>('/v1/billing/failed-payments'),
      cp<Entity[]>('/v1/billing/entities').catch(() => []),
    ])
      .then(([i, f, e]) => {
        setInvoices(i);
        setFailed(f);
        setEntities(e);
      })
      .catch((e: unknown) => {
        setError(describeError(e));
      });
  }, [status]);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      if (done) setNotice(done);
      await load();
    } catch (e) {
      setError(describeError(e));
    }
  };

  const show = (id: string) =>
    act(async () => {
      setProblems(null);
      setOpen(await cp<InvoiceDetail>(`/v1/billing/invoices/${id}`));
    });

  const validate = (id: string) =>
    act(async () =>
      setProblems(
        (await cp<{ problems: string[] }>(`/v1/billing/invoices/${id}/validate`)).problems,
      ),
    );

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}

      <Card title={t('admin.billing.failed')}>
        {failed.length === 0 ? (
          <p>{t('admin.billing.failed.none')}</p>
        ) : (
          <table className="eds-table">
            <thead>
              <tr>
                <th scope="col">{t('admin.billing.tenant')}</th>
                <th scope="col">{t('admin.billing.state')}</th>
                <th scope="col">{t('admin.billing.due')}</th>
                <th scope="col">{t('admin.billing.lastFailure')}</th>
                <th scope="col">{t('admin.billing.nextRetry')}</th>
                <th scope="col">{t('admin.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {failed.map((f) => (
                <tr key={f.tenantId}>
                  <td>
                    <Link href={`/tenants/view?id=${f.tenantId}`}>{f.name}</Link> (
                    {f.region.toUpperCase()})
                  </td>
                  <td>
                    {t(`billing.state.${f.state}` as MessageKey)}
                    <br />
                    <small>{t('admin.billing.since', { date: day(f.pastDueSince) })}</small>
                  </td>
                  <td>
                    {f.invoice
                      ? `${money(f.invoice.dueMinor, f.invoice.currency)} · ${f.invoice.number ?? '—'}`
                      : '—'}
                  </td>
                  <td>
                    {f.lastFailure
                      ? `${f.lastFailure.reason ?? '—'} (${f.lastFailure.method ?? '—'})`
                      : '—'}
                  </td>
                  <td>{when(f.nextRetryAt)}</td>
                  <td>
                    {f.invoice && can('billing.manage') && (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          void act(async () => {
                            const r = await cp<{ result: string }>(
                              `/v1/billing/invoices/${f.invoice!.id}/retry`,
                              { method: 'POST' },
                            );
                            setNotice(t(`admin.billing.retry.${r.result}` as MessageKey));
                          })
                        }
                      >
                        {t('admin.billing.retry')}
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {can('billing.reports') && (
        <Card title={t('admin.billing.gst')}>
          <p>{t('admin.billing.gst.intro')}</p>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
            <TextField
              label={t('admin.billing.from')}
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <TextField
              label={t('admin.billing.to')}
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <a
              href={`${CONTROL_URL}/v1/billing/reports/gst.csv?from=${from}&to=${to}`}
              download
              style={{ marginBottom: 16, fontWeight: 600 }}
            >
              {t('admin.billing.gst.download')}
            </a>
          </div>
        </Card>
      )}

      <Card title={t('admin.billing.invoices')}>
        <SelectField
          label={t('admin.billing.status')}
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          options={[
            { value: '', label: t('admin.billing.status.all') },
            ...['draft', 'open', 'paid', 'void'].map((s) => ({
              value: s,
              label: t(`billing.invoice.status.${s}` as MessageKey),
            })),
          ]}
        />
        {!invoices ? (
          <p>{t('common.loading')}</p>
        ) : (
          <table className="eds-table">
            <thead>
              <tr>
                <th scope="col">{t('billing.invoices.number')}</th>
                <th scope="col">{t('admin.billing.tenant')}</th>
                <th scope="col">{t('billing.invoices.status')}</th>
                <th scope="col">{t('billing.invoices.total')}</th>
                <th scope="col">{t('admin.billing.usd')}</th>
                <th scope="col">{t('billing.invoices.date')}</th>
              </tr>
            </thead>
            <tbody>
              {invoices.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Button
                      variant="secondary"
                      onClick={() => void show(i.id)}
                      aria-label={t('admin.billing.openInvoice', {
                        number: i.number ?? t('billing.invoices.draft'),
                      })}
                    >
                      {i.number ?? t('billing.invoices.draft')}
                    </Button>
                  </td>
                  <td>{i.tenant_name ?? i.tenant_id}</td>
                  <td>{t(`billing.invoice.status.${i.status}` as MessageKey)}</td>
                  <td>{money(i.total_minor, i.currency)}</td>
                  <td>{money(i.usd_total_minor, 'USD')}</td>
                  <td>{day(i.issued_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      {open && (
        <InvoicePanel
          inv={open}
          problems={problems}
          canManage={can('billing.manage')}
          onValidate={() => void validate(open.id)}
          onClose={() => setOpen(null)}
          onCredit={(body) =>
            act(async () => {
              const r = await cp<{
                number: string;
                refund: { status: string; error?: string } | null;
              }>(`/v1/billing/invoices/${open.id}/credit-notes`, { body });
              setNotice(
                t('admin.billing.credited', {
                  number: r.number,
                  refund: r.refund
                    ? t(`admin.billing.refund.${r.refund.status}` as MessageKey)
                    : '',
                }),
              );
              setOpen(await cp<InvoiceDetail>(`/v1/billing/invoices/${open.id}`));
            })
          }
        />
      )}

      {entities.length > 0 && (
        <Card title={t('admin.billing.entities')}>
          {entities.map((e) => (
            <EntityForm
              key={e.key}
              e={e}
              canEdit={can('settings.manage')}
              onSave={(body) =>
                act(() => cp(`/v1/billing/entities/${e.key}`, { body }), t('admin.saved'))
              }
            />
          ))}
        </Card>
      )}

      {can('billing.manage') && (
        <Card title={t('admin.billing.clock')}>
          <p>{t('admin.billing.clock.intro')}</p>
          <Button
            variant="secondary"
            onClick={() =>
              void act(
                () => cp('/v1/billing/jobs/tick', { body: { daily: false } }),
                t('admin.billing.clock.done'),
              )
            }
          >
            {t('admin.billing.clock.run')}
          </Button>
        </Card>
      )}
    </>
  );
}

function InvoicePanel({
  inv,
  problems,
  canManage,
  onValidate,
  onClose,
  onCredit,
}: {
  inv: InvoiceDetail;
  problems: string[] | null;
  canManage: boolean;
  onValidate: () => void;
  onClose: () => void;
  onCredit: (body: {
    taxableMinor: string | null;
    reason: string;
    refund: boolean;
  }) => Promise<void>;
}) {
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [refund, setRefund] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onCredit({ taxableMinor: amount ? amount : null, reason, refund }).then(() => {
      setAmount('');
      setReason('');
    });
  };
  return (
    <Card title={t('admin.billing.invoice', { number: inv.number ?? t('billing.invoices.draft') })}>
      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px' }}>
        <dt>{t('admin.billing.customer')}</dt>
        <dd style={{ margin: 0 }}>
          {inv.customer.legalName}
          {inv.customer.gstin ? ` · ${inv.customer.gstin}` : ''}
        </dd>
        <dt>{t('admin.billing.taxable')}</dt>
        <dd style={{ margin: 0 }}>{money(inv.taxableMinor, inv.currency)}</dd>
        {inv.taxes.map((tx, i) => (
          <div key={i} style={{ display: 'contents' }}>
            <dt>{tx.label}</dt>
            <dd style={{ margin: 0 }}>{money(tx.amountMinor, inv.currency)}</dd>
          </div>
        ))}
        <dt>{t('invoice.total')}</dt>
        <dd style={{ margin: 0 }}>{money(inv.totalMinor, inv.currency)}</dd>
        <dt>{t('admin.billing.paidCredited')}</dt>
        <dd style={{ margin: 0 }}>
          {money(inv.amountPaidMinor, inv.currency)} /{' '}
          {money(inv.amountCreditedMinor, inv.currency)}
        </dd>
        <dt>{t('admin.billing.fx')}</dt>
        <dd style={{ margin: 0 }}>
          {inv.fxRate} ({inv.fxRateDate ?? '—'})
        </dd>
        {inv.placeOfSupply && (
          <>
            <dt>{t('admin.billing.pos')}</dt>
            <dd style={{ margin: 0 }}>{inv.placeOfSupply}</dd>
          </>
        )}
      </dl>
      <h3 style={{ fontSize: 17 }}>{t('admin.billing.payments')}</h3>
      <ul>
        {inv.payments.map((p) => (
          <li key={p.id}>
            {when(p.createdAt)} · {p.gateway} · {p.status} · {money(p.amountMinor, inv.currency)}{' '}
            {p.method ? `· ${p.method}` : ''} {p.failureReason ? `· ${p.failureReason}` : ''}
          </li>
        ))}
      </ul>
      {inv.creditNotes.length > 0 && (
        <>
          <h3 style={{ fontSize: 17 }}>{t('invoice.creditNotes')}</h3>
          <ul>
            {inv.creditNotes.map((c) => (
              <li key={c.id}>
                {c.number} · {money(c.totalMinor, inv.currency)} · {c.reason} · {c.status}
              </li>
            ))}
          </ul>
        </>
      )}
      {inv.regime === 'gst_in' && inv.number && (
        <p>
          <Button variant="secondary" onClick={onValidate}>
            {t('admin.billing.validate')}
          </Button>{' '}
          {problems &&
            (problems.length === 0 ? (
              <span role="status">{t('admin.billing.valid')}</span>
            ) : (
              <span role="alert">{problems.join('; ')}</span>
            ))}
        </p>
      )}
      {canManage && inv.number && inv.status !== 'void' && (
        <form onSubmit={submit} style={{ marginTop: 16 }}>
          <h3 style={{ fontSize: 17 }}>{t('admin.billing.creditNote')}</h3>
          <TextField
            label={t('admin.billing.creditAmount', { currency: inv.currency })}
            hint={t('admin.billing.creditAmount.hint')}
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))}
          />
          <TextField
            label={t('admin.tenants.reason')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44 }}>
            <input type="checkbox" checked={refund} onChange={(e) => setRefund(e.target.checked)} />
            {t('admin.billing.refund')}
          </label>
          <Button type="submit" variant="danger" disabled={reason.trim().length < 3}>
            {t('admin.billing.issueCredit')}
          </Button>
        </form>
      )}
      <p>
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </p>
    </Card>
  );
}

function EntityForm({
  e,
  canEdit,
  onSave,
}: {
  e: Entity;
  canEdit: boolean;
  onSave: (body: unknown) => Promise<void>;
}) {
  const [v, setV] = useState(e);
  const f = (
    k: 'legalName' | 'address' | 'stateCode' | 'gstin' | 'lutArn' | 'taxId' | 'sacCode',
  ) => ({
    value: v[k] ?? '',
    disabled: !canEdit,
    onChange: (ev: { target: { value: string } }) => setV({ ...v, [k]: ev.target.value }),
  });
  return (
    <form
      onSubmit={(ev) => {
        ev.preventDefault();
        void onSave({
          legalName: v.legalName,
          address: v.address,
          stateCode: v.stateCode || null,
          gstin: v.gstin || null,
          lutArn: v.lutArn || null,
          taxId: v.taxId || null,
          sacCode: v.sacCode,
        });
      }}
      style={{ borderTop: '1px solid var(--eds-color-border)', paddingTop: 12, marginTop: 12 }}
    >
      <h3 style={{ fontSize: 17 }}>
        {e.key} · {e.country} ·{' '}
        {t('admin.billing.prefixes', { invoice: e.invoicePrefix, credit: e.creditNotePrefix })}
      </h3>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: '0 16px',
        }}
      >
        <TextField label={t('billing.details.legalName')} {...f('legalName')} />
        <TextField label={t('admin.billing.address')} {...f('address')} />
        {e.country === 'IN' && (
          <>
            <TextField label={t('admin.billing.stateCode')} maxLength={2} {...f('stateCode')} />
            <TextField label={t('billing.details.gstin')} maxLength={15} {...f('gstin')} />
            <TextField label={t('admin.billing.lut')} {...f('lutArn')} />
            <TextField label={t('admin.billing.sac')} maxLength={6} {...f('sacCode')} />
          </>
        )}
        {e.country !== 'IN' && <TextField label={t('admin.billing.taxId')} {...f('taxId')} />}
      </div>
      {canEdit && <Button type="submit">{t('common.save')}</Button>}
    </form>
  );
}
