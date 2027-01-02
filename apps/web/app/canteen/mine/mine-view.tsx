'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { TagPicker } from '../../../components/tag-picker';
import {
  type CanteenMenu,
  type Sale,
  type Wallet,
  containsLabel,
  dietLabel,
  entryLabel,
  newKey,
  payLabel,
  saleStatusLabel,
  slotLabel,
  toMinor,
} from '../../../lib/canteen';
import { money } from '../../../lib/money';
import { dateText, useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

interface Account {
  kind: 'student' | 'staff';
  id: string;
  name: string;
  branchId: string;
  allergies: string[];
  diets: string[];
  canPay: boolean;
  canOrder: boolean;
  wallet: Wallet | null;
  spentTodayMinor: number;
  entries: { id: string; kind: string; amountMinor: number; offline: boolean; at: string }[];
  purchases: (Sale & { lines: { name: string; quantity: number; amountMinor: number }[] })[];
  preorders: { id: string; status: string; date: string; slot: string; cancellable: boolean }[];
}

interface Mine {
  currency: string;
  paymentMode: 'prepaid' | 'postpaid';
  onlineTopups: boolean;
  people: Account[];
}

/** For families and staff: canteen balance, top-ups, controls, pre-orders and purchases. */
export function MineView() {
  use(browser('The canteen belongs to the organisation open in this tab.'));
  const params = useSearchParams();
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('canteen') && can('canteen.view');
  const mine = useResource<Mine>(tenant, on ? '/v1/canteen/mine' : null);
  const { notice, error, busy, run } = useAction();
  const checkoutId = params.get('checkout');
  const [checkout, setCheckout] = useState<string | null>(null);

  useEffect(() => {
    if (!tenant || !checkoutId || !on) return;
    regionApi<{ status: string; balanceMinor: number; currency: string }>(
      tenant,
      `/v1/canteen/topups/checkout/${checkoutId}`,
    )
      .then((c) =>
        setCheckout(
          c.status === 'paid'
            ? t('ca.topupDone', { balance: money(c.balanceMinor, c.currency) })
            : c.status === 'failed'
              ? t('ca.topupFailed')
              : t('ca.topupPending'),
        ),
      )
      .catch(() => undefined);
  }, [tenant, checkoutId, on]);

  if (!tenant) return null;
  const currency = mine.data?.currency ?? info?.tenant.currency ?? 'INR';

  return (
    <PageShell title={t('ca.mine')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ca.mine')}</h1>
      {(tenantError || mine.error) && <Alert tone="error">{tenantError ?? mine.error}</Alert>}
      {info && !on && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {checkout && <Alert tone="info">{checkout}</Alert>}
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {mine.data && mine.data.people.length === 0 && <p>{t('ca.nobodyMine')}</p>}
      {mine.data?.people.map((a) => (
        <PersonCard
          key={a.id}
          tenant={tenant}
          a={a}
          currency={currency}
          postpaid={mine.data!.paymentMode === 'postpaid'}
          online={mine.data!.onlineTopups}
          busy={busy}
          run={run}
          reload={mine.reload}
        />
      ))}
    </PageShell>
  );
}

function PersonCard({
  tenant,
  a,
  currency,
  postpaid,
  online,
  busy,
  run,
  reload,
}: {
  tenant: CurrentTenant;
  a: Account;
  currency: string;
  postpaid: boolean;
  online: boolean;
  busy: boolean;
  run: ReturnType<typeof useAction>['run'];
  reload: () => Promise<unknown>;
}) {
  const ref = a.kind === 'student' ? { studentId: a.id } : { staffId: a.id };
  const [amount, setAmount] = useState('');
  const [limit, setLimit] = useState(
    a.wallet?.dailyLimitMinor === null || !a.wallet ? '' : String(a.wallet.dailyLimitMinor / 100),
  );
  const [blocked, setBlocked] = useState<string[]>(a.wallet?.blockedCategories ?? []);
  const menus = useResource<{ menus: CanteenMenu[] }>(
    tenant,
    a.canOrder ? `/v1/canteen/menus?branchId=${a.branchId}` : null,
  );
  const [order, setOrder] = useState<Record<string, Record<string, number>>>({});
  const categories = [
    ...new Set((menus.data?.menus ?? []).flatMap((m) => m.items.map((i) => i.category))),
    ...blocked,
  ].filter((c, k, all) => all.indexOf(c) === k);

  const topUp = (e: FormEvent) => {
    e.preventDefault();
    const amountMinor = toMinor(amount);
    if (!amountMinor) return;
    void run(
      () =>
        regionApi<{ url: string }>(tenant, '/v1/canteen/topups/checkout', {
          method: 'POST',
          body: { ...ref, amountMinor },
        }),
      undefined,
      (r) => window.location.assign(r.url),
    );
  };
  const saveControls = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/canteen/wallets/controls', {
          method: 'PUT',
          body: {
            ...ref,
            dailyLimitMinor: limit.trim() ? toMinor(limit) : null,
            blockedCategories: blocked,
            blockedItemIds: a.wallet?.blockedItemIds ?? [],
          },
        }),
      t('ca.controlsSaved'),
      reload,
    );
  };
  const place = (m: CanteenMenu) => {
    const lines = Object.entries(order[m.id] ?? {})
      .filter(([, q]) => q > 0)
      .map(([itemId, quantity]) => ({ itemId, quantity }));
    if (!lines.length) return;
    void run(
      () =>
        regionApi(tenant, '/v1/canteen/preorders', {
          method: 'POST',
          body: {
            menuId: m.id,
            ...ref,
            lines,
            payMethod: postpaid && a.kind === 'student' && !a.wallet ? 'fee_account' : 'wallet',
            idempotencyKey: newKey(),
          },
        }),
      t('ca.ordered'),
      async () => {
        setOrder({ ...order, [m.id]: {} });
        await Promise.all([reload(), menus.reload()]);
      },
    );
  };
  const cancel = (id: string) =>
    void run(
      () => regionApi(tenant, `/v1/canteen/preorders/${id}/cancel`, { method: 'POST' }),
      t('ca.cancelled'),
      reload,
    );
  const open = (menus.data?.menus ?? []).filter((m) => m.preorderOpen && m.items.length);

  return (
    <Card title={a.name}>
      <p style={{ fontSize: 20, margin: '0 0 8px' }}>
        {a.wallet
          ? t('ca.balance', { amount: money(a.wallet.balanceMinor, currency) })
          : t('ca.noWallet')}
      </p>
      <p style={{ marginTop: 0 }}>
        {t('ca.spentToday', { amount: money(a.spentTodayMinor, currency) })}
      </p>
      {(a.allergies.length > 0 || a.diets.length > 0) && (
        <p>
          {a.allergies.length > 0 &&
            t('ca.allergicTo', { list: a.allergies.map(containsLabel).join(', ') })}
          {a.allergies.length > 0 && a.diets.length > 0 && ' · '}
          {a.diets.length > 0 && t('ca.dietIs', { list: a.diets.map(dietLabel).join(', ') })}
        </p>
      )}

      {a.canPay &&
        (online ? (
          <form
            onSubmit={topUp}
            style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
          >
            <TextField
              label={t('ca.topupAmount', { currency })}
              inputMode="decimal"
              required
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <Button type="submit" disabled={busy}>
              {t('ca.topupOnline', { name: a.name })}
            </Button>
          </form>
        ) : (
          <p>{t('ca.topupAtOffice')}</p>
        ))}

      {open.map((m) => (
        <div key={m.id}>
          <h2 style={{ fontSize: 18 }}>
            {t('ca.orderFor', { date: dateText(m.date), slot: slotLabel(m.slot) })}
          </h2>
          <TableRegion
            label={t('ca.orderFor', { date: dateText(m.date), slot: slotLabel(m.slot) })}
          >
            <thead>
              <tr>
                <th scope="col">{t('ca.itemName')}</th>
                <th scope="col">{t('ca.price')}</th>
                <th scope="col">{t('ca.quantity')}</th>
              </tr>
            </thead>
            <tbody>
              {m.items.map((i) => (
                <tr key={i.id}>
                  <td>{i.name}</td>
                  <td>{money(i.priceMinor, currency)}</td>
                  <td>
                    <input
                      type="number"
                      min={0}
                      max={10}
                      aria-label={t('ca.quantityOf', { name: i.name })}
                      value={order[m.id]?.[i.id] ?? 0}
                      onChange={(e) =>
                        setOrder({
                          ...order,
                          [m.id]: { ...(order[m.id] ?? {}), [i.id]: Number(e.target.value) },
                        })
                      }
                      style={{ width: 64, minHeight: 44 }}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
          <Button disabled={busy} onClick={() => place(m)}>
            {t('ca.placeOrder')}
          </Button>
        </div>
      ))}

      {a.preorders.length > 0 && (
        <>
          <h2 style={{ fontSize: 18 }}>{t('ca.preorders')}</h2>
          <ul>
            {a.preorders.map((p) => (
              <li key={p.id}>
                {dateText(p.date)} · {slotLabel(p.slot)} ·{' '}
                {t(`ca.po.${p.status}` as 'ca.po.placed')}{' '}
                {p.cancellable && (
                  <Button variant="secondary" disabled={busy} onClick={() => cancel(p.id)}>
                    {t('ca.cancelOrder', { date: dateText(p.date), slot: slotLabel(p.slot) })}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {a.canOrder && a.kind === 'student' && (
        <form onSubmit={saveControls}>
          <h2 style={{ fontSize: 18 }}>{t('ca.controls')}</h2>
          <TextField
            label={t('ca.dailyLimit', { currency })}
            hint={t('ca.dailyLimitHint')}
            inputMode="decimal"
            value={limit}
            onChange={(e) => setLimit(e.target.value)}
          />
          {categories.length > 0 && (
            <TagPicker
              legend={t('ca.blockCategories')}
              options={categories.map((c) => ({ value: c, label: c }))}
              value={blocked}
              onChange={setBlocked}
            />
          )}
          <Button type="submit" variant="secondary" disabled={busy}>
            {t('ca.saveControls')}
          </Button>
        </form>
      )}

      {a.purchases.length > 0 && (
        <TableRegion label={t('ca.purchasesOf', { name: a.name })}>
          <thead>
            <tr>
              <th scope="col">{t('ca.date')}</th>
              <th scope="col">{t('ca.order')}</th>
              <th scope="col">{t('ca.amount')}</th>
              <th scope="col">{t('ca.payWith')}</th>
              <th scope="col">{t('ca.status')}</th>
            </tr>
          </thead>
          <tbody>
            {a.purchases.map((s) => (
              <tr key={s.id}>
                <td>{dateText(s.saleDate)}</td>
                <td>{s.lines.map((l) => `${l.quantity} × ${l.name}`).join(', ')}</td>
                <td>{money(s.totalMinor, currency)}</td>
                <td>{payLabel(s.payMethod)}</td>
                <td>{saleStatusLabel(s.status)}</td>
              </tr>
            ))}
          </tbody>
        </TableRegion>
      )}
      {a.entries.length > 0 && (
        <details>
          <summary style={{ minHeight: 44, display: 'flex', alignItems: 'center' }}>
            {t('ca.walletHistory')}
          </summary>
          <ul>
            {a.entries.map((e) => (
              <li key={e.id}>
                {new Date(e.at).toLocaleString()} · {entryLabel(e.kind)} ·{' '}
                {money(e.amountMinor, currency)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}
