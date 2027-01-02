'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { TagPicker } from '../../components/tag-picker';
import {
  type CanteenItem,
  type CanteenMenu,
  containsLabel,
  containsOptions,
  foodTypeLabel,
  foodTypeOptions,
  slotLabel,
  slotOptions,
  toMinor,
} from '../../lib/canteen';
import { money } from '../../lib/money';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Settings {
  paymentMode: 'prepaid' | 'postpaid';
  offlineAllowanceMinor: number;
  lowBalanceMinor: number;
  uncollected: 'charge' | 'refund';
  purchaseAlerts: boolean;
}

const addDaysIso = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const todayIso = () => new Date().toISOString().slice(0, 10);

/** The canteen (ADR 0016): the way in to each screen, and items, menus and settings. */
export function CanteenView() {
  use(browser('The canteen belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('canteen');
  const manage = on && can('canteen.manage');
  const currency = info?.tenant.currency ?? 'INR';
  const { structure } = useStructure(tenant, manage);
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState('');
  const branch = branchId || branches[0]?.value || '';
  const items = useResource<{ items: CanteenItem[] }>(
    tenant,
    manage && branch ? `/v1/canteen/items?branchId=${branch}` : null,
  );
  const [from] = useState(todayIso);
  const menus = useResource<{ menus: CanteenMenu[] }>(
    tenant,
    manage && branch
      ? `/v1/canteen/menus?branchId=${branch}&from=${from}&to=${addDaysIso(from, 13)}`
      : null,
  );
  const settings = useResource<Settings>(tenant, manage ? '/v1/canteen/settings' : null);
  const { notice, error, busy, run } = useAction();

  const blank = {
    name: '',
    category: '',
    price: '',
    foodType: 'veg',
    contains: [] as string[],
    tax: '0',
  };
  const [item, setItem] = useState(blank);
  const [menu, setMenu] = useState({
    date: addDaysIso(todayIso(), 1),
    slot: 'lunch',
    cutoff: '',
    itemIds: [] as string[],
  });
  const [s, setS] = useState<Settings | null>(null);
  const cur = s ?? settings.data;
  if (!tenant) return null;

  const addItem = (e: FormEvent) => {
    e.preventDefault();
    const priceMinor = toMinor(item.price);
    if (priceMinor === null) return;
    void run(
      () =>
        regionApi(tenant, '/v1/canteen/items', {
          method: 'POST',
          body: {
            branchId: branch,
            name: item.name,
            category: item.category,
            priceMinor,
            foodType: item.foodType,
            contains: item.contains,
            taxRateBp: Math.round(Number(item.tax || 0) * 100),
          },
        }),
      t('ca.itemAdded'),
      async () => {
        setItem(blank);
        await items.reload();
      },
    );
  };
  const toggleAvailable = (i: CanteenItem) =>
    void run(
      () =>
        regionApi(tenant, `/v1/canteen/items/${i.id}`, {
          method: 'PUT',
          body: {
            name: i.name,
            category: i.category,
            priceMinor: i.priceMinor,
            foodType: i.foodType,
            contains: i.contains,
            taxRateBp: i.taxRateBp,
            inventoryItemId: i.inventoryItemId,
            available: !i.available,
          },
        }),
      undefined,
      () => items.reload(),
    );
  const saveMenu = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/canteen/menus', {
          method: 'PUT',
          body: {
            branchId: branch,
            date: menu.date,
            slot: menu.slot,
            preorderCutoffAt: menu.cutoff ? new Date(menu.cutoff).toISOString() : null,
            items: menu.itemIds.map((itemId) => ({ itemId })),
          },
        }),
      t('ca.menuSaved'),
      () => menus.reload(),
    );
  };
  const closeMenu = (m: CanteenMenu) =>
    void run(
      () => regionApi(tenant, `/v1/canteen/menus/${m.id}/close`, { method: 'POST' }),
      t('ca.menuClosed'),
      () => menus.reload(),
    );
  const saveSettings = (e: FormEvent) => {
    e.preventDefault();
    if (!cur) return;
    void run(
      () => regionApi<Settings>(tenant, '/v1/canteen/settings', { method: 'PUT', body: cur }),
      t('common.saved'),
      async () => {
        setS(null);
        await settings.reload();
      },
    );
  };
  const live = (items.data?.items ?? []).filter((i) => !i.archived);

  return (
    <PageShell title={t('ca.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ca.title')}</h1>
      {(tenantError || items.error || menus.error) && (
        <Alert tone="error">{tenantError ?? items.error ?? menus.error}</Alert>
      )}
      {info && !on && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {on && (
        <nav
          aria-label={t('ca.screens')}
          style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}
        >
          {can('canteen.view') && <Link href="/canteen/mine">{t('ca.mine')}</Link>}
          {can('canteen.sell') && <Link href="/canteen/counter">{t('ca.counter')}</Link>}
          {(can('canteen.collect') || can('canteen.refund')) && (
            <Link href="/canteen/office">{t('ca.office')}</Link>
          )}
          {can('canteen.reports') && <Link href="/canteen/reports">{t('ca.reports')}</Link>}
        </nav>
      )}

      {manage && branches.length > 1 && (
        <SelectField
          label={t('tr.branch')}
          options={branches}
          value={branch}
          onChange={(e) => setBranchId(e.target.value)}
        />
      )}

      {manage && items.data && (
        <Card title={t('ca.items')}>
          {live.length === 0 ? (
            <p>{t('ca.noItems')}</p>
          ) : (
            <TableRegion label={t('ca.items')}>
              <thead>
                <tr>
                  <th scope="col">{t('ca.itemName')}</th>
                  <th scope="col">{t('ca.category')}</th>
                  <th scope="col">{t('ca.price')}</th>
                  <th scope="col">{t('ca.foodType')}</th>
                  <th scope="col">{t('ca.contains')}</th>
                  <th scope="col">{t('ca.stock')}</th>
                  <th scope="col">{t('ca.availability')}</th>
                </tr>
              </thead>
              <tbody>
                {live.map((i) => (
                  <tr key={i.id}>
                    <td>{i.name}</td>
                    <td>{i.category}</td>
                    <td>{money(i.priceMinor, currency)}</td>
                    <td>{foodTypeLabel(i.foodType)}</td>
                    <td>{i.contains.map(containsLabel).join(', ') || '—'}</td>
                    <td>{i.onHand ?? '—'}</td>
                    <td>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => toggleAvailable(i)}
                      >
                        {i.available
                          ? t('ca.markOut', { name: i.name })
                          : t('ca.markIn', { name: i.name })}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('ca.newItem')}>
          <form onSubmit={addItem}>
            <TextField
              label={t('ca.itemName')}
              required
              maxLength={120}
              value={item.name}
              onChange={(e) => setItem({ ...item, name: e.target.value })}
            />
            <TextField
              label={t('ca.category')}
              hint={t('ca.categoryHint')}
              required
              maxLength={60}
              value={item.category}
              onChange={(e) => setItem({ ...item, category: e.target.value })}
            />
            <TextField
              label={t('ca.priceIn', { currency })}
              required
              inputMode="decimal"
              value={item.price}
              onChange={(e) => setItem({ ...item, price: e.target.value })}
            />
            <SelectField
              label={t('ca.foodType')}
              options={foodTypeOptions}
              value={item.foodType}
              onChange={(e) => setItem({ ...item, foodType: e.target.value })}
            />
            <TagPicker
              legend={t('ca.contains')}
              hint={t('ca.containsHint')}
              options={containsOptions}
              value={item.contains}
              onChange={(contains) => setItem({ ...item, contains })}
            />
            <TextField
              label={t('ca.taxPercent')}
              hint={t('ca.taxHint')}
              inputMode="decimal"
              value={item.tax}
              onChange={(e) => setItem({ ...item, tax: e.target.value })}
            />
            <Button type="submit" disabled={busy || !branch}>
              {t('ca.addItem')}
            </Button>
          </form>
        </Card>
      )}

      {manage && (
        <Card title={t('ca.menus')}>
          {(menus.data?.menus ?? []).length === 0 ? (
            <p>{t('ca.noMenus')}</p>
          ) : (
            <TableRegion label={t('ca.menus')}>
              <thead>
                <tr>
                  <th scope="col">{t('ca.date')}</th>
                  <th scope="col">{t('ca.slot')}</th>
                  <th scope="col">{t('ca.onMenu')}</th>
                  <th scope="col">{t('ca.preorders')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {menus.data!.menus.map((m) => (
                  <tr key={m.id}>
                    <td>{dateText(m.date)}</td>
                    <td>{slotLabel(m.slot)}</td>
                    <td>{m.items.map((i) => i.name).join(', ') || '—'}</td>
                    <td>
                      {m.closedAt
                        ? t('ca.closed')
                        : m.preorderOpen
                          ? t('ca.preorderOpen')
                          : t('ca.preorderShut')}
                      {' · '}
                      {t('ca.orderedCount', { n: m.items.reduce((a, i) => a + i.ordered, 0) })}
                    </td>
                    <td style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <Link href={`/canteen/counter?prep=${m.id}`}>{t('ca.prep')}</Link>
                      {!m.closedAt && (
                        <Button variant="secondary" disabled={busy} onClick={() => closeMenu(m)}>
                          {t('ca.closeMenu', { date: dateText(m.date), slot: slotLabel(m.slot) })}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          <h2 style={{ fontSize: 18 }}>{t('ca.setMenu')}</h2>
          <form onSubmit={saveMenu}>
            <TextField
              label={t('ca.date')}
              type="date"
              required
              value={menu.date}
              onChange={(e) => setMenu({ ...menu, date: e.target.value })}
            />
            <SelectField
              label={t('ca.slot')}
              options={slotOptions}
              value={menu.slot}
              onChange={(e) => setMenu({ ...menu, slot: e.target.value })}
            />
            <TextField
              label={t('ca.cutoff')}
              hint={t('ca.cutoffHint')}
              type="datetime-local"
              value={menu.cutoff}
              onChange={(e) => setMenu({ ...menu, cutoff: e.target.value })}
            />
            <TagPicker
              legend={t('ca.onMenu')}
              options={live.map((i) => ({
                value: i.id,
                label: `${i.name} (${money(i.priceMinor, currency)})`,
              }))}
              value={menu.itemIds}
              onChange={(itemIds) => setMenu({ ...menu, itemIds })}
            />
            <Button type="submit" disabled={busy || !branch}>
              {t('ca.saveMenu')}
            </Button>
          </form>
        </Card>
      )}

      {manage && cur && (
        <Card title={t('ca.settings')}>
          <form onSubmit={saveSettings}>
            <SelectField
              label={t('ca.paymentMode')}
              hint={t('ca.paymentModeHint')}
              options={[
                { value: 'prepaid', label: t('ca.prepaid') },
                { value: 'postpaid', label: t('ca.postpaid') },
              ]}
              value={cur.paymentMode}
              onChange={(e) =>
                setS({ ...cur, paymentMode: e.target.value as Settings['paymentMode'] })
              }
            />
            <TextField
              label={t('ca.allowance', { currency })}
              hint={t('ca.allowanceHint')}
              inputMode="decimal"
              value={String(cur.offlineAllowanceMinor / 100)}
              onChange={(e) =>
                setS({ ...cur, offlineAllowanceMinor: toMinor(e.target.value) ?? 0 })
              }
            />
            <TextField
              label={t('ca.lowBalance', { currency })}
              hint={t('ca.lowBalanceHint')}
              inputMode="decimal"
              value={String(cur.lowBalanceMinor / 100)}
              onChange={(e) => setS({ ...cur, lowBalanceMinor: toMinor(e.target.value) ?? 0 })}
            />
            <SelectField
              label={t('ca.uncollected')}
              options={[
                { value: 'charge', label: t('ca.uncollectedCharge') },
                { value: 'refund', label: t('ca.uncollectedRefund') },
              ]}
              value={cur.uncollected}
              onChange={(e) =>
                setS({ ...cur, uncollected: e.target.value as Settings['uncollected'] })
              }
            />
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44 }}>
              <input
                type="checkbox"
                checked={cur.purchaseAlerts}
                onChange={(e) => setS({ ...cur, purchaseAlerts: e.target.checked })}
              />
              {t('ca.purchaseAlerts')}
            </label>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
