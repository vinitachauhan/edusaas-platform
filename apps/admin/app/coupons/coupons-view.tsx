'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { toMajor, toMinor } from '../../lib/money';
import { useStaff, when } from '../../lib/staff';

interface Coupon {
  id: string;
  code: string;
  name: string;
  kind: 'percent' | 'flat';
  percentOffBp: number | null;
  amountOffUsdMinor: string | null;
  duration: 'once' | 'repeating' | 'forever';
  durationCycles: number | null;
  plans: string[] | null;
  tenantId: string | null;
  campaign: string | null;
  expiresAt: string | null;
  maxRedemptions: number | null;
  redemptions: number;
  active: boolean;
}

const blank = {
  code: '',
  name: '',
  kind: 'percent' as 'percent' | 'flat',
  percent: '10',
  amount: '',
  duration: 'once' as Coupon['duration'],
  cycles: '3',
  plans: '',
  tenantId: '',
  campaign: '',
  expiresAt: '',
  maxRedemptions: '',
};

/** Discount codes: per tenant, per plan or per campaign; percent or flat (USD, converted at checkout). */
export function CouponsView() {
  const { can } = useStaff();
  const [list, setList] = useState<Coupon[] | null>(null);
  const [f, setF] = useState(blank);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<Coupon[]>('/v1/billing/coupons')
        .then(setList)
        .catch((e: unknown) => setError(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const create = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    let amountOffUsdMinor: string | null;
    try {
      amountOffUsdMinor = f.kind === 'flat' ? toMinor(f.amount) : null;
    } catch {
      setError(t('admin.plans.badPrice'));
      return;
    }
    cp('/v1/billing/coupons', {
      body: {
        code: f.code,
        name: f.name,
        kind: f.kind,
        percentOffBp: f.kind === 'percent' ? Math.round(Number(f.percent) * 100) : null,
        amountOffUsdMinor,
        duration: f.duration,
        durationCycles: f.duration === 'repeating' ? Number(f.cycles) : null,
        plans: f.plans.trim() ? f.plans.split(',').map((p) => p.trim()) : null,
        tenantId: f.tenantId.trim() || null,
        campaign: f.campaign.trim() || null,
        expiresAt: f.expiresAt ? new Date(`${f.expiresAt}T23:59:59`).toISOString() : null,
        maxRedemptions: f.maxRedemptions ? Number(f.maxRedemptions) : null,
      },
    })
      .then(() => {
        setF(blank);
        setNotice(t('admin.coupons.created'));
        return load();
      })
      .catch((err: unknown) => setError(describeError(err)));
  };

  const toggle = (c: Coupon) =>
    cp(`/v1/billing/coupons/${c.id}/active`, { body: { active: !c.active } })
      .then(load)
      .catch((e: unknown) => setError(describeError(e)));

  const set = (k: keyof typeof blank) => ({
    value: f[k],
    onChange: (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value }),
  });

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {can('plans.manage') && (
        <Card title={t('admin.coupons.new')}>
          <form
            onSubmit={create}
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '0 16px',
            }}
          >
            <TextField
              label={t('admin.coupons.code')}
              hint={t('admin.coupons.code.hint')}
              maxLength={30}
              {...set('code')}
            />
            <TextField label={t('admin.coupons.name')} maxLength={100} {...set('name')} />
            <SelectField
              label={t('admin.coupons.kind')}
              {...set('kind')}
              options={[
                { value: 'percent', label: t('admin.coupons.kind.percent') },
                { value: 'flat', label: t('admin.coupons.kind.flat') },
              ]}
            />
            {f.kind === 'percent' ? (
              <TextField
                label={t('admin.coupons.percent')}
                inputMode="decimal"
                {...set('percent')}
              />
            ) : (
              <TextField
                label={t('admin.coupons.amount')}
                hint={t('admin.coupons.amount.hint')}
                inputMode="decimal"
                {...set('amount')}
              />
            )}
            <SelectField
              label={t('admin.coupons.duration')}
              {...set('duration')}
              options={(['once', 'repeating', 'forever'] as const).map((d) => ({
                value: d,
                label: t(`admin.coupons.duration.${d}` as MessageKey),
              }))}
            />
            {f.duration === 'repeating' && (
              <TextField label={t('admin.coupons.cycles')} inputMode="numeric" {...set('cycles')} />
            )}
            <TextField
              label={t('admin.coupons.plans')}
              hint={t('admin.coupons.plans.hint')}
              {...set('plans')}
            />
            <TextField
              label={t('admin.coupons.tenant')}
              hint={t('admin.coupons.tenant.hint')}
              {...set('tenantId')}
            />
            <TextField label={t('admin.coupons.campaign')} {...set('campaign')} />
            <TextField label={t('admin.coupons.expires')} type="date" {...set('expiresAt')} />
            <TextField
              label={t('admin.coupons.max')}
              inputMode="numeric"
              {...set('maxRedemptions')}
            />
            <div style={{ alignSelf: 'end', marginBottom: 16 }}>
              <Button type="submit" disabled={f.code.trim().length < 3 || f.name.trim().length < 2}>
                {t('admin.coupons.create')}
              </Button>
            </div>
          </form>
        </Card>
      )}
      {!list ? (
        <p>{t('common.loading')}</p>
      ) : list.length === 0 ? (
        <p>{t('admin.coupons.none')}</p>
      ) : (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.coupons.code')}</th>
              <th scope="col">{t('admin.coupons.discount')}</th>
              <th scope="col">{t('admin.coupons.duration')}</th>
              <th scope="col">{t('admin.coupons.limits')}</th>
              <th scope="col">{t('admin.coupons.used')}</th>
              <th scope="col">{t('admin.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <tr key={c.id}>
                <td>
                  <code>{c.code}</code>
                  <br />
                  <small>{c.name}</small>
                </td>
                <td>
                  {c.kind === 'percent'
                    ? `${(c.percentOffBp ?? 0) / 100}%`
                    : `$${toMajor(c.amountOffUsdMinor)}`}
                </td>
                <td>
                  {c.duration === 'repeating'
                    ? t('admin.coupons.repeating', { count: c.durationCycles ?? 0 })
                    : t(`admin.coupons.duration.${c.duration}` as MessageKey)}
                </td>
                <td>
                  {[
                    c.plans?.join(', '),
                    c.tenantId && t('admin.coupons.oneTenant'),
                    c.campaign,
                    c.expiresAt && t('admin.coupons.until', { date: when(c.expiresAt) }),
                  ]
                    .filter(Boolean)
                    .join(' · ') || '—'}
                </td>
                <td>
                  {c.redemptions}
                  {c.maxRedemptions ? ` / ${c.maxRedemptions}` : ''}
                </td>
                <td>
                  {can('plans.manage') && (
                    <Button variant="secondary" onClick={() => void toggle(c)}>
                      {c.active ? t('admin.coupons.disable') : t('admin.coupons.enable')}
                    </Button>
                  )}
                  {!c.active && <span> {t('admin.coupons.disabled')}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
