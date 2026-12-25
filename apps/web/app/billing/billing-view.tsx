'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { GST_STATES } from '@edusaas/billing';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { describeError } from '../../lib/errors';
import { day, money } from '../../lib/money';
import { currentTenant, regionApi } from '../../lib/tenant';

type Cycle = 'monthly' | 'annual';
type MethodHint = 'upi' | 'card' | 'emandate';

interface PlanOption {
  key: string;
  name: string;
  description: string;
  limits: Record<string, number | null>;
  minBilledStudents: number;
  prices: Array<{
    cycle: Cycle;
    slabMin: number;
    slabMax: number | null;
    unitMinor: string | null;
  }>;
}

interface Overview {
  state: string;
  planKey: string;
  planName: string;
  cycle: Cycle;
  limits: Record<string, number | null>;
  trialEndsAt: string | null;
  currentPeriodStart: string | null;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  pending: { planKey: string | null; cycle: Cycle | null } | null;
  complimentary: { endsAt: string | null; reason: string } | null;
  coupon: { code: string; name: string } | null;
  currency: string;
  recurringMinor: string | null;
  billedStudents: number | null;
  upgradeRequired: boolean;
  overPlanCap: boolean;
  usage: { activeStudents: number; staff: number; branches: number };
  paymentMethod: { kind: string; label: string } | null;
  openInvoice: {
    id: string;
    number: string | null;
    amountDueMinor: string;
    dueAt: string | null;
    kind: string;
  } | null;
  account: {
    legalName: string;
    addressLine1: string | null;
    addressLine2: string | null;
    city: string | null;
    stateCode: string | null;
    postalCode: string | null;
    gstin: string | null;
    billingEmail: string | null;
    billingPhone: string | null;
    country: string;
  };
  taxRegime: string;
  rate: { rate: string; date: string } | null;
  plans: PlanOption[];
}

interface Quote {
  id: string;
  purpose: 'purchase' | 'upgrade' | 'addon';
  planName?: string;
  addonName?: string;
  credits?: Partial<Record<'sms' | 'whatsapp', number>>;
  cycle: Cycle;
  students: number;
  currency: string;
  fxRate: string;
  fxRateDate: string;
  lines: Array<{
    kind: string;
    description: string;
    quantity: number;
    unitMinor: string;
    amountMinor: string;
  }>;
  taxes: Array<{ label: string; amountMinor: string }>;
  subtotalMinor: string;
  taxMinor: string;
  totalMinor: string;
  expiresAt: string;
}

interface CreditPack {
  key: string;
  name: string;
  description: string | null;
  credits: Partial<Record<'sms' | 'whatsapp', number>>;
  currency: string;
  unitMinor: string;
}

interface InvoiceRow {
  id: string;
  number: string | null;
  kind: string;
  status: string;
  currency: string;
  total_minor: string;
  issued_at: string | null;
  paid_at: string | null;
}

const ACTIVE_LIKE = ['active', 'past_due', 'cancelled'];
const stateTone = (s: string) =>
  s === 'active' || s === 'complimentary'
    ? 'success'
    : s === 'trialing'
      ? 'info'
      : s === 'past_due' || s === 'cancelled'
        ? 'warning'
        : 'error';

/** The unit price that applies to `students` in this cycle, or null for custom pricing. */
function unitFor(plan: PlanOption, cycle: Cycle, students: number) {
  const billed = Math.max(students, plan.minBilledStudents);
  const slab = plan.prices.find(
    (p) => p.cycle === cycle && billed >= p.slabMin && (p.slabMax === null || billed <= p.slabMax),
  );
  return slab?.unitMinor ? { unit: slab.unitMinor, billed } : null;
}

/**
 * The owner's billing page (Flow 2, ADR 0005): plan and trial, usage against plan
 * limits, buying and changing plans, invoices, payment method and GST details.
 */
export function BillingView() {
  use(
    browser(
      'Billing reads the organisation open in this tab and the checkout result in the address bar.',
    ),
  );
  const router = useRouter();
  const [tenant] = useState(currentTenant);
  const [params] = useState(() => new URLSearchParams(window.location.search));
  const [data, setData] = useState<Overview | null>(null);
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cycle, setCycle] = useState<Cycle>('monthly');
  const [quote, setQuote] = useState<Quote | null>(null);
  const [method, setMethod] = useState<MethodHint>('upi');
  const [coupon, setCoupon] = useState('');
  const [account, setAccount] = useState<Overview['account'] | null>(null);
  const [packs, setPacks] = useState<CreditPack[] | null>(null);
  const [packQty, setPackQty] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    if (!tenant) return Promise.resolve();
    return Promise.all([
      regionApi<Overview>(tenant, '/v1/billing'),
      regionApi<InvoiceRow[]>(tenant, '/v1/billing/invoices'),
    ])
      .then(([o, inv]) => {
        regionApi<CreditPack[]>(tenant, '/v1/billing/credit-packs')
          .then(setPacks)
          .catch(() => setPacks([]));
        setData(o);
        setInvoices(inv);
        setAccount(o.account);
        setCycle((c) => (o.state === 'trialing' ? c : o.cycle));
      })
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) router.replace('/switch');
        else setError(describeError(e));
      });
  }, [tenant, router]);

  useEffect(() => {
    if (!tenant) {
      router.replace('/switch');
      return;
    }
    void load();
  }, [tenant, router, load]);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (!tenant) return null;
  const returnUrl = `${window.location.origin}/billing`;
  const india = data?.account.country === 'IN';
  const checkoutResult = params.get('checkout');

  const getQuote = (planKey: string) =>
    run(async () => {
      setQuote(await regionApi<Quote>(tenant, '/v1/billing/quotes', { body: { planKey, cycle } }));
    });

  const getPackQuote = (addonKey: string) =>
    run(async () => {
      setQuote(
        await regionApi<Quote>(tenant, '/v1/billing/addon-quotes', {
          body: { addonKey, quantity: Number(packQty[addonKey] ?? '1') || 1 },
        }),
      );
    });

  const accept = () =>
    run(async () => {
      if (!quote) return;
      const r = await regionApi<{ status: string; url?: string }>(
        tenant,
        `/v1/billing/quotes/${quote.id}/accept`,
        {
          body: { returnUrl, methodHint: india ? method : 'card' },
        },
      );
      if (r.status === 'checkout' && r.url) {
        window.location.assign(r.url);
        return;
      }
      setQuote(null);
      setNotice(t(r.status === 'pending' ? 'billing.payment.pending' : 'billing.payment.done'));
      await load();
    });

  const payOpen = () =>
    run(async () => {
      if (!data?.openInvoice) return;
      const r = await regionApi<{ url: string }>(
        tenant,
        `/v1/billing/invoices/${data.openInvoice.id}/pay`,
        {
          body: { returnUrl, methodHint: india ? method : 'card' },
        },
      );
      window.location.assign(r.url);
    });

  const simple = (path: string, done: MessageKey, confirmText?: string) => () => {
    if (confirmText && !window.confirm(confirmText)) return;
    void run(async () => {
      await regionApi(tenant, path, { method: 'POST' });
      setNotice(t(done));
      await load();
    });
  };

  const scheduleChange = (planKey: string) =>
    run(async () => {
      await regionApi(tenant, '/v1/billing/change', { body: { planKey, cycle } });
      setNotice(t('billing.change.scheduled'));
      await load();
    });

  const saveAccount = (e: FormEvent) => {
    e.preventDefault();
    if (!account) return;
    void run(async () => {
      await regionApi(tenant, '/v1/billing/account', {
        body: {
          legalName: account.legalName,
          addressLine1: account.addressLine1 || null,
          addressLine2: account.addressLine2 || null,
          city: account.city || null,
          stateCode: account.stateCode || null,
          postalCode: account.postalCode || null,
          ...(india ? { gstin: account.gstin || null } : {}),
          billingEmail: account.billingEmail || null,
          billingPhone: account.billingPhone || null,
        },
      });
      setNotice(t('billing.details.saved'));
      await load();
    });
  };

  const applyCoupon = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      await regionApi(tenant, '/v1/billing/coupon', { body: { code: coupon } });
      setCoupon('');
      setNotice(t('billing.coupon.applied'));
      await load();
    });
  };

  const field = (key: keyof Overview['account']) => ({
    value: (account?.[key] as string | null) ?? '',
    onChange: (e: { target: { value: string } }) =>
      setAccount((a) => (a ? { ...a, [key]: e.target.value } : a)),
  });

  const paid = data ? ACTIVE_LIKE.includes(data.state) : false;
  return (
    <PageShell title={t('billing.title')}>
      <p>
        <Link href="/home">{t('billing.backHome')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('billing.title')}</h1>
      {params.get('welcome') && <Alert tone="success">{t('billing.welcome')}</Alert>}
      {checkoutResult === 'success' && (
        <Alert tone="success">{t('billing.checkout.success')}</Alert>
      )}
      {(checkoutResult === 'failed' || checkoutResult === 'cancelled') && (
        <Alert tone="warning">{t('billing.checkout.failed')}</Alert>
      )}
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {!data && !error && <p>{t('common.loading')}</p>}
      {data && (
        <>
          <Card title={t('billing.plan.current')}>
            <Alert tone={stateTone(data.state)}>
              <strong>{t(`billing.state.${data.state}` as MessageKey)}</strong>
              {' — '}
              {data.state === 'trialing' &&
                t('billing.trial.ends', { date: day(data.trialEndsAt) })}
              {data.state === 'complimentary' &&
                (data.complimentary?.endsAt
                  ? t('billing.comp.until', { date: day(data.complimentary.endsAt) })
                  : t('billing.comp.open'))}
              {data.state === 'active' &&
                t('billing.active.renews', { date: day(data.currentPeriodEnd) })}
              {data.state === 'cancelled' &&
                t('billing.cancelled.until', { date: day(data.currentPeriodEnd) })}
              {data.state === 'past_due' && t('billing.pastDue.explain')}
              {data.state === 'read_only' && t('billing.readOnly.explain')}
              {data.state === 'suspended' && t('billing.suspended.explain')}
            </Alert>
            <dl
              style={{
                display: 'grid',
                gridTemplateColumns: 'max-content 1fr',
                gap: '6px 16px',
                margin: 0,
              }}
            >
              <dt>{t('billing.plan')}</dt>
              <dd style={{ margin: 0 }}>
                {data.planName} · {t(`billing.cycle.${data.cycle}` as MessageKey)}
              </dd>
              {paid && data.recurringMinor && (
                <>
                  <dt>{t('billing.recurring')}</dt>
                  <dd style={{ margin: 0 }}>
                    {money(data.recurringMinor, data.currency)} ·{' '}
                    {t('billing.billedStudents', { count: data.billedStudents ?? 0 })}
                  </dd>
                </>
              )}
              {data.pending && (
                <>
                  <dt>{t('billing.pending')}</dt>
                  <dd style={{ margin: 0 }}>
                    {t('billing.pending.detail', {
                      plan:
                        data.plans.find((p) => p.key === data.pending?.planKey)?.name ??
                        data.pending.planKey ??
                        data.planName,
                      cycle: t(`billing.cycle.${data.pending.cycle ?? data.cycle}` as MessageKey),
                      date: day(data.currentPeriodEnd),
                    })}
                  </dd>
                </>
              )}
              {data.coupon && (
                <>
                  <dt>{t('billing.coupon')}</dt>
                  <dd style={{ margin: 0 }}>
                    {data.coupon.code} — {data.coupon.name}
                  </dd>
                </>
              )}
            </dl>
            <h3 style={{ fontSize: 17 }}>{t('billing.usage')}</h3>
            <ul>
              {(['activeStudents', 'staff', 'branches'] as const).map((k) => {
                const limitKey = k === 'activeStudents' ? 'students' : k;
                const limit = data.limits[limitKey];
                return (
                  <li key={k}>
                    {t(`billing.usage.${k}` as MessageKey, { count: data.usage[k] })}{' '}
                    {limit === null || limit === undefined
                      ? t('billing.usage.unlimited')
                      : t('billing.usage.of', { limit })}
                  </li>
                );
              })}
            </ul>
            {(data.overPlanCap || data.upgradeRequired) && (
              <Alert tone="warning">{t('billing.overCap')}</Alert>
            )}
          </Card>

          {data.openInvoice && (
            <Card title={t('billing.due.title')}>
              <p>
                {t('billing.due.amount', {
                  amount: money(data.openInvoice.amountDueMinor, data.currency),
                  number: data.openInvoice.number ?? '—',
                  date: day(data.openInvoice.dueAt),
                })}
              </p>
              {india && <MethodPicker value={method} onChange={setMethod} />}
              <Button onClick={() => void payOpen()} disabled={busy}>
                {t('billing.due.pay')}
              </Button>
            </Card>
          )}

          <Card title={paid ? t('billing.plans.change') : t('billing.plans.choose')}>
            <fieldset
              style={{ border: 0, padding: 0, margin: '0 0 16px', display: 'flex', gap: 16 }}
            >
              <legend style={{ fontWeight: 600, marginBottom: 8 }}>{t('billing.cycle')}</legend>
              {(['monthly', 'annual'] as const).map((c) => (
                <label
                  key={c}
                  style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 44 }}
                >
                  <input
                    type="radio"
                    name="cycle"
                    value={c}
                    checked={cycle === c}
                    onChange={() => setCycle(c)}
                  />
                  {t(`billing.cycle.${c}` as MessageKey)}
                </label>
              ))}
            </fieldset>
            {!data.rate && data.currency !== 'USD' && (
              <Alert tone="warning">{t('billing.noRate')}</Alert>
            )}
            <ul style={{ listStyle: 'none', padding: 0, display: 'grid', gap: 12 }}>
              {data.plans.map((p) => {
                const price = unitFor(p, cycle, data.usage.activeStudents);
                const current = p.key === data.planKey && cycle === data.cycle && paid;
                return (
                  <li
                    key={p.key}
                    style={{
                      border: '1px solid var(--eds-color-border)',
                      borderRadius: 8,
                      padding: 16,
                    }}
                  >
                    <h3 style={{ margin: '0 0 4px', fontSize: 18 }}>{p.name}</h3>
                    <p style={{ margin: '0 0 8px', color: 'var(--eds-color-text-muted)' }}>
                      {p.description}
                    </p>
                    <p style={{ margin: '0 0 8px' }}>
                      {price
                        ? t('billing.plans.price', {
                            unit: money(price.unit, data.currency),
                            cycle: t(`billing.cycle.${cycle}` as MessageKey),
                            students: price.billed,
                            total: money(String(Number(price.unit) * price.billed), data.currency),
                          })
                        : t('billing.plans.custom')}
                    </p>
                    {current ? (
                      <strong>{t('billing.plans.current')}</strong>
                    ) : price ? (
                      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        <Button disabled={busy} onClick={() => void getQuote(p.key)}>
                          {paid
                            ? t('billing.plans.upgradeNow', { plan: p.name })
                            : t('billing.plans.buy', { plan: p.name })}
                        </Button>
                        {paid && data.state !== 'cancelled' && (
                          <Button
                            variant="secondary"
                            disabled={busy}
                            onClick={() => void scheduleChange(p.key)}
                          >
                            {t('billing.plans.atRenewal', { plan: p.name })}
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </Card>

          {quote && (
            <Card
              title={
                quote.purpose === 'addon'
                  ? t('billing.credits.quoteTitle', { name: quote.addonName ?? '' })
                  : t('billing.quote.title', { plan: quote.planName ?? '' })
              }
            >
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <caption style={{ textAlign: 'left', marginBottom: 8 }}>
                  {quote.purpose === 'addon'
                    ? t('billing.credits.gives', {
                        sms: quote.credits?.sms ?? 0,
                        whatsapp: quote.credits?.whatsapp ?? 0,
                      })
                    : t(
                        quote.purpose === 'upgrade'
                          ? 'billing.quote.upgrade'
                          : 'billing.quote.purchase',
                        {
                          cycle: t(`billing.cycle.${quote.cycle}` as MessageKey),
                        },
                      )}
                </caption>
                <tbody>
                  {quote.lines.map((l, i) => (
                    <tr key={i}>
                      <th
                        scope="row"
                        style={{ textAlign: 'left', fontWeight: 400, padding: '4px 0' }}
                      >
                        {l.description}
                      </th>
                      <td style={{ textAlign: 'right' }}>{money(l.amountMinor, quote.currency)}</td>
                    </tr>
                  ))}
                  {quote.taxes.map((tx, i) => (
                    <tr key={`t${i}`}>
                      <th
                        scope="row"
                        style={{ textAlign: 'left', fontWeight: 400, padding: '4px 0' }}
                      >
                        {tx.label}
                      </th>
                      <td style={{ textAlign: 'right' }}>
                        {money(tx.amountMinor, quote.currency)}
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <th
                      scope="row"
                      style={{
                        textAlign: 'left',
                        padding: '8px 0',
                        borderTop: '1px solid var(--eds-color-border)',
                      }}
                    >
                      {t('billing.quote.total')}
                    </th>
                    <td
                      style={{
                        textAlign: 'right',
                        fontWeight: 700,
                        borderTop: '1px solid var(--eds-color-border)',
                      }}
                    >
                      {money(quote.totalMinor, quote.currency)}
                    </td>
                  </tr>
                </tbody>
              </table>
              {quote.currency !== 'USD' && (
                <p style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                  {t('billing.quote.rate', {
                    rate: quote.fxRate,
                    date: quote.fxRateDate,
                    currency: quote.currency,
                  })}
                </p>
              )}
              <p style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                {t('billing.quote.valid', { date: new Date(quote.expiresAt).toLocaleString() })}
              </p>
              {india && !data.paymentMethod && <MethodPicker value={method} onChange={setMethod} />}
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                <Button disabled={busy} onClick={() => void accept()}>
                  {data.paymentMethod
                    ? t('billing.quote.payWith', { method: data.paymentMethod.label })
                    : t('billing.quote.checkout')}
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => setQuote(null)}>
                  {t('common.cancel')}
                </Button>
              </div>
            </Card>
          )}

          {packs && (
            <div id="credits">
              <Card title={t('billing.credits.title')}>
                <p>{t('billing.credits.intro')}</p>
                {!packs.length && <p>{t('billing.credits.none')}</p>}
                {packs.map((p) => (
                  <div
                    key={p.key}
                    style={{
                      display: 'flex',
                      gap: 12,
                      alignItems: 'flex-end',
                      flexWrap: 'wrap',
                      borderTop: '1px solid var(--eds-color-border)',
                      paddingTop: 12,
                    }}
                  >
                    <div style={{ flex: '1 1 240px' }}>
                      <strong>{p.name}</strong>
                      <br />
                      <small>
                        {t('billing.credits.gives', {
                          sms: p.credits.sms ?? 0,
                          whatsapp: p.credits.whatsapp ?? 0,
                        })}{' '}
                        · {t('billing.credits.each', { price: money(p.unitMinor, p.currency) })}
                      </small>
                      {p.description && <p style={{ margin: '4px 0' }}>{p.description}</p>}
                    </div>
                    <TextField
                      label={t('billing.credits.qty', { name: p.name })}
                      type="number"
                      min={1}
                      max={100}
                      value={packQty[p.key] ?? '1'}
                      onChange={(e) => setPackQty({ ...packQty, [p.key]: e.target.value })}
                    />
                    <Button
                      variant="secondary"
                      disabled={busy || !!data.openInvoice}
                      onClick={() => void getPackQuote(p.key)}
                    >
                      {t('billing.credits.quote')}
                    </Button>
                  </div>
                ))}
                {data.openInvoice && <p>{t('billing.credits.payFirst')}</p>}
              </Card>
            </div>
          )}

          <Card title={t('billing.method.title')}>
            {data.paymentMethod ? (
              <>
                <p>{data.paymentMethod.label}</p>
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={simple(
                    '/v1/billing/payment-method/remove',
                    'billing.method.removed',
                    t('billing.method.removeConfirm'),
                  )}
                >
                  {t('billing.method.remove')}
                </Button>
              </>
            ) : (
              <p>{t('billing.method.none')}</p>
            )}
          </Card>

          {account && (
            <Card title={t('billing.details.title')}>
              <form onSubmit={saveAccount} noValidate>
                <TextField
                  label={t('billing.details.legalName')}
                  required
                  maxLength={200}
                  {...field('legalName')}
                />
                <TextField
                  label={t('billing.details.address1')}
                  maxLength={200}
                  autoComplete="address-line1"
                  {...field('addressLine1')}
                />
                <TextField
                  label={t('billing.details.address2')}
                  maxLength={200}
                  autoComplete="address-line2"
                  {...field('addressLine2')}
                />
                <TextField
                  label={t('billing.details.city')}
                  maxLength={100}
                  autoComplete="address-level2"
                  {...field('city')}
                />
                {india ? (
                  <SelectField
                    label={t('billing.details.state')}
                    hint={t('billing.details.state.hint')}
                    {...field('stateCode')}
                    options={[
                      { value: '', label: t('billing.details.state.choose') },
                      ...Object.entries(GST_STATES)
                        .filter(([code]) => code !== '97')
                        .sort(([, a], [, b]) => a.localeCompare(b))
                        .map(([code, name]) => ({ value: code, label: name })),
                    ]}
                  />
                ) : (
                  <TextField
                    label={t('billing.details.usState')}
                    maxLength={2}
                    autoComplete="address-level1"
                    {...field('stateCode')}
                  />
                )}
                <TextField
                  label={t(india ? 'billing.details.pin' : 'billing.details.zip')}
                  maxLength={20}
                  autoComplete="postal-code"
                  {...field('postalCode')}
                />
                {india && (
                  <TextField
                    label={t('billing.details.gstin')}
                    hint={t('billing.details.gstin.hint')}
                    maxLength={15}
                    autoCapitalize="characters"
                    spellCheck={false}
                    {...field('gstin')}
                  />
                )}
                <TextField
                  label={t('billing.details.email')}
                  type="email"
                  maxLength={254}
                  autoComplete="email"
                  {...field('billingEmail')}
                />
                <TextField
                  label={t('billing.details.phone')}
                  hint={t('billing.details.phone.hint')}
                  type="tel"
                  maxLength={16}
                  autoComplete="tel"
                  {...field('billingPhone')}
                />
                <Button type="submit" disabled={busy}>
                  {t('common.save')}
                </Button>
              </form>
            </Card>
          )}

          <Card title={t('billing.coupon.title')}>
            <form
              onSubmit={applyCoupon}
              style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
              noValidate
            >
              <TextField
                label={t('billing.coupon.code')}
                maxLength={30}
                value={coupon}
                onChange={(e) => setCoupon(e.target.value)}
              />
              <Button
                type="submit"
                disabled={busy || coupon.trim().length < 3}
                style={{ marginBottom: 16 }}
              >
                {t('billing.coupon.apply')}
              </Button>
            </form>
          </Card>

          <Card title={t('billing.invoices.title')}>
            {invoices.length === 0 ? (
              <p>{t('billing.invoices.none')}</p>
            ) : (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th scope="col" style={{ textAlign: 'left' }}>
                      {t('billing.invoices.number')}
                    </th>
                    <th scope="col" style={{ textAlign: 'left' }}>
                      {t('billing.invoices.date')}
                    </th>
                    <th scope="col" style={{ textAlign: 'left' }}>
                      {t('billing.invoices.status')}
                    </th>
                    <th scope="col" style={{ textAlign: 'right' }}>
                      {t('billing.invoices.total')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {invoices.map((i) => (
                    <tr key={i.id}>
                      <td>
                        <Link href={`/billing/invoice?id=${encodeURIComponent(i.id)}`}>
                          {i.number ?? t('billing.invoices.draft')}
                        </Link>
                      </td>
                      <td>{day(i.issued_at)}</td>
                      <td>{t(`billing.invoice.status.${i.status}` as MessageKey)}</td>
                      <td style={{ textAlign: 'right' }}>{money(i.total_minor, i.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          {data.state === 'active' && (
            <Button
              variant="danger"
              disabled={busy}
              onClick={simple(
                '/v1/billing/cancel',
                'billing.cancel.done',
                t('billing.cancel.confirm', { date: day(data.currentPeriodEnd) }),
              )}
            >
              {t('billing.cancel')}
            </Button>
          )}
          {data.state === 'cancelled' && (
            <Button disabled={busy} onClick={simple('/v1/billing/resume', 'billing.resume.done')}>
              {t('billing.resume')}
            </Button>
          )}
        </>
      )}
    </PageShell>
  );
}

function MethodPicker({
  value,
  onChange,
}: {
  value: MethodHint;
  onChange: (m: MethodHint) => void;
}) {
  return (
    <fieldset style={{ border: 0, padding: 0, margin: '0 0 16px' }}>
      <legend style={{ fontWeight: 600, marginBottom: 8 }}>{t('billing.method.choose')}</legend>
      {(['upi', 'card', 'emandate'] as const).map((m) => (
        <label key={m} style={{ display: 'flex', gap: 6, alignItems: 'center', minHeight: 44 }}>
          <input
            type="radio"
            name="method"
            value={m}
            checked={value === m}
            onChange={() => onChange(m)}
          />
          {t(`billing.method.${m}` as MessageKey)}
        </label>
      ))}
    </fieldset>
  );
}
