'use client';

import { useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { day, money } from '../../../lib/money';
import { useStaff, when } from '../../../lib/staff';

interface Panel {
  state: string;
  planName: string;
  cycle: string;
  trialEndsAt: string | null;
  currentPeriodEnd: string | null;
  currency: string;
  recurringMinor: string | null;
  coupon: { code: string; name: string } | null;
  usage: { activeStudents: number; staff: number; branches: number };
  limits: Record<string, number | null>;
  paymentMethod: { label: string } | null;
  openInvoice: { number: string | null; amountDueMinor: string } | null;
  grants: Array<{
    id: string;
    startsAt: string;
    endsAt: string | null;
    reason: string;
    revokedAt: string | null;
  }>;
  events: Array<{
    id: string;
    kind: string;
    from: string | null;
    to: string | null;
    reason: string | null;
    at: string;
  }>;
  invoices: Array<{
    id: string;
    number: string | null;
    status: string;
    currency: string;
    total_minor: string;
    issued_at: string | null;
  }>;
}

/** One tenant's subscription in the console: trial and complimentary grants, coupons, history. */
export function TenantBilling({ tenantId }: { tenantId: string }) {
  const { can } = useStaff();
  const [p, setP] = useState<Panel | null | 'none'>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [trialEnd, setTrialEnd] = useState('');
  const [compEnd, setCompEnd] = useState('');
  const [compReason, setCompReason] = useState('');
  const [code, setCode] = useState('');

  const load = useCallback(
    () =>
      cp<Panel>(`/v1/tenants/${tenantId}/billing`)
        .then(setP)
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 404) setP('none');
          else setError(describeError(e));
        }),
    [tenantId],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (path: string, body: object, done: MessageKey) => {
    setError(null);
    setNotice(null);
    try {
      await cp(`/v1/tenants/${tenantId}/billing${path}`, { body });
      setNotice(t(done));
      await load();
    } catch (e) {
      setError(describeError(e));
    }
  };

  if (p === null) return error ? <Alert tone="error">{error}</Alert> : <p>{t('common.loading')}</p>;
  if (p === 'none')
    return (
      <Card title={t('admin.tb.title')}>
        <p>{t('admin.tb.none')}</p>
      </Card>
    );
  return (
    <Card title={t('admin.tb.title')}>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px' }}>
        <dt>{t('admin.billing.state')}</dt>
        <dd style={{ margin: 0 }}>{t(`billing.state.${p.state}` as MessageKey)}</dd>
        <dt>{t('billing.plan')}</dt>
        <dd style={{ margin: 0 }}>
          {p.planName} · {t(`billing.cycle.${p.cycle}` as MessageKey)}
          {p.recurringMinor ? ` · ${money(p.recurringMinor, p.currency)}` : ''}
        </dd>
        {p.trialEndsAt && (
          <>
            <dt>{t('admin.tb.trialEnds')}</dt>
            <dd style={{ margin: 0 }}>{when(p.trialEndsAt)}</dd>
          </>
        )}
        {p.currentPeriodEnd && (
          <>
            <dt>{t('admin.tb.periodEnds')}</dt>
            <dd style={{ margin: 0 }}>{day(p.currentPeriodEnd)}</dd>
          </>
        )}
        <dt>{t('billing.usage')}</dt>
        <dd style={{ margin: 0 }}>
          {t('admin.tb.usage', {
            students: p.usage.activeStudents,
            staff: p.usage.staff,
            branches: p.usage.branches,
            sLimit: p.limits.students ?? '∞',
            stLimit: p.limits.staff ?? '∞',
            bLimit: p.limits.branches ?? '∞',
          })}
        </dd>
        <dt>{t('billing.method.title')}</dt>
        <dd style={{ margin: 0 }}>{p.paymentMethod?.label ?? '—'}</dd>
        {p.openInvoice && (
          <>
            <dt>{t('admin.billing.due')}</dt>
            <dd style={{ margin: 0 }}>
              {money(p.openInvoice.amountDueMinor, p.currency)} · {p.openInvoice.number ?? '—'}
            </dd>
          </>
        )}
        {p.coupon && (
          <>
            <dt>{t('billing.coupon')}</dt>
            <dd style={{ margin: 0 }}>{p.coupon.code}</dd>
          </>
        )}
      </dl>

      {can('tenants.trial') && (
        <>
          <h3 style={{ fontSize: 17 }}>{t('admin.tb.trial')}</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
            <TextField
              label={t('admin.tb.trialEnd')}
              type="date"
              value={trialEnd}
              onChange={(e) => setTrialEnd(e.target.value)}
            />
            <Button
              disabled={!trialEnd}
              style={{ marginBottom: 16 }}
              onClick={() =>
                void act(
                  '/trial',
                  { endsAt: new Date(`${trialEnd}T23:59:59`).toISOString() },
                  'admin.saved',
                )
              }
            >
              {t('admin.tb.setTrial')}
            </Button>
          </div>
          <h3 style={{ fontSize: 17 }}>{t('admin.tb.comp')}</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
            <TextField
              label={t('admin.tb.compEnd')}
              hint={t('admin.tb.compEnd.hint')}
              type="date"
              value={compEnd}
              onChange={(e) => setCompEnd(e.target.value)}
            />
            <TextField
              label={t('admin.tenants.reason')}
              value={compReason}
              onChange={(e) => setCompReason(e.target.value)}
            />
            <Button
              disabled={compReason.trim().length < 3}
              style={{ marginBottom: 16 }}
              onClick={() =>
                void act(
                  '/complimentary',
                  {
                    endsAt: compEnd ? new Date(`${compEnd}T23:59:59`).toISOString() : null,
                    reason: compReason,
                  },
                  'admin.tb.granted',
                )
              }
            >
              {t('admin.tb.grant')}
            </Button>
          </div>
          <ul>
            {p.grants.map((g) => (
              <li key={g.id}>
                {when(g.startsAt)} → {g.endsAt ? when(g.endsAt) : t('admin.tb.openEnded')} ·{' '}
                {g.reason}
                {g.revokedAt ? ` · ${t('admin.tb.revoked', { date: when(g.revokedAt) })}` : ''}{' '}
                {!g.revokedAt && (
                  <Button
                    variant="secondary"
                    onClick={() =>
                      void act(`/complimentary/${g.id}/revoke`, {}, 'admin.tb.revokedDone')
                    }
                  >
                    {t('admin.tb.revoke')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {can('tenants.discount') && (
        <>
          <h3 style={{ fontSize: 17 }}>{t('billing.coupon.title')}</h3>
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'end' }}>
            <TextField
              label={t('billing.coupon.code')}
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
            <Button
              disabled={code.trim().length < 3}
              style={{ marginBottom: 16 }}
              onClick={() => void act('/coupon', { code }, 'billing.coupon.applied')}
            >
              {t('billing.coupon.apply')}
            </Button>
            {p.coupon && (
              <Button
                variant="secondary"
                style={{ marginBottom: 16 }}
                onClick={() => void act('/coupon/remove', {}, 'admin.saved')}
              >
                {t('admin.tb.removeCoupon')}
              </Button>
            )}
          </div>
        </>
      )}

      <h3 style={{ fontSize: 17 }}>{t('billing.invoices.title')}</h3>
      {p.invoices.length === 0 ? (
        <p>{t('billing.invoices.none')}</p>
      ) : (
        <ul>
          {p.invoices.map((i) => (
            <li key={i.id}>
              {i.number ?? t('billing.invoices.draft')} ·{' '}
              {t(`billing.invoice.status.${i.status}` as MessageKey)} ·{' '}
              {money(i.total_minor, i.currency)} · {day(i.issued_at)}
            </li>
          ))}
        </ul>
      )}

      <h3 style={{ fontSize: 17 }}>{t('admin.tb.history')}</h3>
      <ol style={{ maxHeight: 280, overflow: 'auto' }}>
        {p.events.map((e) => (
          <li key={e.id}>
            {when(e.at)} · {e.kind}
            {e.from !== e.to && e.to ? ` · ${e.from ?? '—'} → ${e.to}` : ''}
            {e.reason ? ` (${e.reason})` : ''}
          </li>
        ))}
      </ol>
    </Card>
  );
}
