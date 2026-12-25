'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { toMinor } from '../../lib/fees';
import { money } from '../../lib/money';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Item {
  id: string;
  branchId: string;
  name: string;
  sku: string | null;
  kind: 'asset' | 'consumable';
  unit: string;
  reorderLevel: number;
  onHand: number;
  low: boolean;
  archived: boolean;
}

interface Movement {
  id: string;
  kind: string;
  quantity: number;
  issuedTo: string | null;
  note: string | null;
  supplier: string | null;
  invoiceNo: string | null;
  at: string;
}

interface Purchase {
  id: string;
  supplier: string;
  invoiceNo: string | null;
  purchasedOn: string;
  paidFrom: string;
  totalMinor: number;
  currency: string;
}

interface Line {
  itemId: string;
  quantity: string;
  unitCost: string;
}

/** Inventory (ADR 0014 section 6): stock moves only by recorded movements; purchases reach the ledger. */
export function InventoryView() {
  use(browser('Inventory belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const manage = !!info && can('inventory.manage') && hasModule('inventory');
  const { structure } = useStructure(tenant, manage);
  const [lowOnly, setLowOnly] = useState(false);
  const items = useResource<{ items: Item[] }>(
    tenant,
    manage ? `/v1/inventory/items${lowOnly ? '?low=1' : ''}` : null,
  );
  const purchases = useResource<{ purchases: Purchase[] }>(
    tenant,
    manage ? '/v1/inventory/purchases' : null,
  );
  const [open, setOpen] = useState<string | null>(null);
  const moves = useResource<{ item: Item; movements: Movement[] }>(
    tenant,
    open ? `/v1/inventory/items/${open}/movements` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [ni, setNi] = useState({
    branchId: '',
    name: '',
    sku: '',
    kind: 'consumable',
    unit: 'pcs',
    reorder: '0',
  });
  const [mv, setMv] = useState({ kind: 'issue', quantity: '', issuedTo: '', note: '' });
  const [pf, setPf] = useState({
    branchId: '',
    supplier: '',
    invoiceNo: '',
    purchasedOn: new Date().toLocaleDateString('en-CA'),
    paidFrom: 'bank',
  });
  const [lines, setLines] = useState<Line[]>([{ itemId: '', quantity: '', unitCost: '' }]);
  if (!tenant) return null;
  const currency = info?.tenant.currency ?? 'INR';
  const branches = branchOptions(structure);
  const purchaseBranch = pf.branchId || branches[0]?.value;
  const itemOptions = (items.data?.items ?? [])
    .filter((i) => !i.archived && i.branchId === purchaseBranch)
    .map((i) => ({ value: i.id, label: `${i.name} (${i.unit})` }));

  const addItem = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/inventory/items', {
          method: 'POST',
          body: {
            branchId: ni.branchId || branches[0]?.value,
            name: ni.name,
            sku: ni.sku || null,
            kind: ni.kind,
            unit: ni.unit || 'pcs',
            reorderLevel: Number(ni.reorder) || 0,
          },
        }),
      t('inv.itemAdded'),
      async () => {
        setNi({ ...ni, name: '', sku: '' });
        await items.reload();
      },
    );
  };

  const move = (e: FormEvent) => {
    e.preventDefault();
    if (!open) return;
    void run(
      () =>
        regionApi(tenant, `/v1/inventory/items/${open}/movements`, {
          method: 'POST',
          body: {
            kind: mv.kind,
            quantity: Number(mv.quantity),
            issuedTo: mv.issuedTo || null,
            note: mv.note || null,
          },
        }),
      t('inv.moved'),
      async () => {
        setMv({ ...mv, quantity: '', issuedTo: '', note: '' });
        await Promise.all([moves.reload(), items.reload()]);
      },
    );
  };

  const purchase = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ totalMinor: number }>(tenant, '/v1/inventory/purchases', {
          method: 'POST',
          body: {
            branchId: purchaseBranch,
            supplier: pf.supplier,
            invoiceNo: pf.invoiceNo || null,
            purchasedOn: pf.purchasedOn,
            paidFrom: pf.paidFrom,
            lines: lines
              .filter((l) => l.itemId || itemOptions[0])
              .map((l) => ({
                itemId: l.itemId || itemOptions[0]!.value,
                quantity: Number(l.quantity),
                unitCostMinor: toMinor(l.unitCost) ?? 0,
              })),
          },
        }),
      t('inv.purchased'),
      async () => {
        setPf({ ...pf, supplier: '', invoiceNo: '' });
        setLines([{ itemId: '', quantity: '', unitCost: '' }]);
        await Promise.all([items.reload(), purchases.reload(), open ? moves.reload() : undefined]);
      },
    );
  };

  const setLine = (i: number, patch: Partial<Line>) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const current = moves.data?.item;

  return (
    <PageShell title={t('inv.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('inv.title')}</h1>
      {(tenantError || items.error) && <Alert tone="error">{tenantError ?? items.error}</Alert>}
      {info && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {manage && items.data && (
        <Card title={t('inv.stock')}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={lowOnly}
              onChange={(e) => setLowOnly(e.target.checked)}
            />
            {t('inv.lowOnly')}
          </label>
          {items.data.items.length === 0 ? (
            <p>{t('inv.noItems')}</p>
          ) : (
            <TableRegion label={t('inv.stock')}>
              <thead>
                <tr>
                  <th scope="col">{t('inv.item')}</th>
                  <th scope="col">{t('inv.kind')}</th>
                  <th scope="col">{t('inv.onHand')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {items.data.items.map((i) => (
                  <tr key={i.id}>
                    <td>
                      {i.name}
                      {i.sku && ` · ${i.sku}`}
                      {i.archived && ` (${t('common.archived')})`}
                    </td>
                    <td>{t(`inv.k.${i.kind}` as 'inv.k.asset')}</td>
                    <td>
                      {i.onHand} {i.unit}
                      {i.low && ` · ${t('inv.low')}`}
                    </td>
                    <td>
                      <Button variant="secondary" onClick={() => setOpen(i.id)}>
                        {t('inv.openItem', { name: i.name })}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && open && current && (
        <Card title={t('inv.movementsOf', { name: current.name })}>
          <p style={{ marginTop: 0 }}>
            {t('inv.onHand')}: {current.onHand} {current.unit}{' '}
            <Button variant="secondary" onClick={() => setOpen(null)}>
              {t('common.close')}
            </Button>
          </p>
          <form onSubmit={move}>
            <SelectField
              label={t('inv.movement')}
              options={['issue', 'return', 'adjust', 'dispose'].map((k) => ({
                value: k,
                label: t(`inv.mk.${k}` as 'inv.mk.issue'),
              }))}
              value={mv.kind}
              onChange={(e) => setMv({ ...mv, kind: e.target.value })}
            />
            <TextField
              label={t('inv.quantity')}
              hint={mv.kind === 'adjust' ? t('inv.adjustHint') : undefined}
              inputMode="decimal"
              required
              value={mv.quantity}
              onChange={(e) => setMv({ ...mv, quantity: e.target.value })}
            />
            {mv.kind === 'issue' && (
              <TextField
                label={t('inv.issuedTo')}
                hint={t('common.optional')}
                value={mv.issuedTo}
                onChange={(e) => setMv({ ...mv, issuedTo: e.target.value })}
              />
            )}
            <TextField
              label={t('inv.note')}
              hint={mv.kind === 'adjust' ? t('inv.noteRequired') : t('common.optional')}
              required={mv.kind === 'adjust'}
              value={mv.note}
              onChange={(e) => setMv({ ...mv, note: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('inv.record')}
            </Button>
          </form>
          {moves.data && moves.data.movements.length > 0 && (
            <TableRegion label={t('inv.movementsOf', { name: current.name })}>
              <thead>
                <tr>
                  <th scope="col">{t('inv.when')}</th>
                  <th scope="col">{t('inv.movement')}</th>
                  <th scope="col">{t('inv.quantity')}</th>
                  <th scope="col">{t('inv.detail')}</th>
                </tr>
              </thead>
              <tbody>
                {moves.data.movements.map((m) => (
                  <tr key={m.id}>
                    <td>{dateText(m.at.slice(0, 10))}</td>
                    <td>{t(`inv.mk.${m.kind}` as 'inv.mk.issue')}</td>
                    <td>{m.quantity > 0 ? `+${m.quantity}` : m.quantity}</td>
                    <td>
                      {[m.issuedTo, m.supplier, m.invoiceNo, m.note].filter(Boolean).join(' · ') ||
                        '–'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('inv.newPurchase')}>
          <form onSubmit={purchase}>
            {branches.length > 1 && (
              <SelectField
                label={t('tr.branch')}
                options={branches}
                value={purchaseBranch}
                onChange={(e) => setPf({ ...pf, branchId: e.target.value })}
              />
            )}
            <TextField
              label={t('inv.supplier')}
              required
              value={pf.supplier}
              onChange={(e) => setPf({ ...pf, supplier: e.target.value })}
            />
            <TextField
              label={t('inv.invoiceNo')}
              hint={t('common.optional')}
              value={pf.invoiceNo}
              onChange={(e) => setPf({ ...pf, invoiceNo: e.target.value })}
            />
            <TextField
              label={t('inv.purchasedOn')}
              type="date"
              required
              value={pf.purchasedOn}
              onChange={(e) => setPf({ ...pf, purchasedOn: e.target.value })}
            />
            <SelectField
              label={t('inv.paidFrom')}
              options={['bank', 'cash', 'payable'].map((k) => ({
                value: k,
                label: t(`inv.pf.${k}` as 'inv.pf.bank'),
              }))}
              value={pf.paidFrom}
              onChange={(e) => setPf({ ...pf, paidFrom: e.target.value })}
            />
            {itemOptions.length === 0 ? (
              <p>{t('inv.addItemsFirst')}</p>
            ) : (
              lines.map((l, i) => (
                <fieldset
                  key={i}
                  style={{
                    marginBottom: 12,
                    border: '1px solid var(--eds-color-border)',
                    padding: 12,
                  }}
                >
                  <legend>{t('inv.lineN', { n: i + 1 })}</legend>
                  <SelectField
                    label={t('inv.item')}
                    options={itemOptions}
                    value={l.itemId || itemOptions[0]!.value}
                    onChange={(e) => setLine(i, { itemId: e.target.value })}
                  />
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <TextField
                      label={t('inv.quantity')}
                      inputMode="decimal"
                      required
                      value={l.quantity}
                      onChange={(e) => setLine(i, { quantity: e.target.value })}
                      style={{ minWidth: 0, flex: '1 1 120px' }}
                    />
                    <TextField
                      label={t('inv.unitCost')}
                      inputMode="decimal"
                      required
                      value={l.unitCost}
                      onChange={(e) => setLine(i, { unitCost: e.target.value })}
                      style={{ minWidth: 0, flex: '1 1 120px' }}
                    />
                  </div>
                  {lines.length > 1 && (
                    <Button
                      variant="danger"
                      onClick={() => setLines(lines.filter((_, j) => j !== i))}
                    >
                      {t('inv.removeLine', { n: i + 1 })}
                    </Button>
                  )}
                </fieldset>
              ))
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                disabled={!itemOptions.length}
                onClick={() => setLines([...lines, { itemId: '', quantity: '', unitCost: '' }])}
              >
                {t('inv.addLine')}
              </Button>
              <Button type="submit" disabled={busy || !itemOptions.length}>
                {t('inv.recordPurchase')}
              </Button>
            </div>
          </form>
          {purchases.data && purchases.data.purchases.length > 0 && (
            <TableRegion label={t('inv.purchases')}>
              <thead>
                <tr>
                  <th scope="col">{t('inv.purchasedOn')}</th>
                  <th scope="col">{t('inv.supplier')}</th>
                  <th scope="col">{t('inv.total')}</th>
                </tr>
              </thead>
              <tbody>
                {purchases.data.purchases.map((p) => (
                  <tr key={p.id}>
                    <td>{dateText(p.purchasedOn)}</td>
                    <td>
                      {p.supplier}
                      {p.invoiceNo && ` · ${p.invoiceNo}`}
                    </td>
                    <td>
                      {money(p.totalMinor, p.currency || currency)} ·{' '}
                      {t(`inv.pf.${p.paidFrom}` as 'inv.pf.bank')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('inv.newItem')}>
          <form onSubmit={addItem}>
            {branches.length > 1 && (
              <SelectField
                label={t('tr.branch')}
                options={branches}
                value={ni.branchId || branches[0]?.value}
                onChange={(e) => setNi({ ...ni, branchId: e.target.value })}
              />
            )}
            <TextField
              label={t('inv.item')}
              required
              value={ni.name}
              onChange={(e) => setNi({ ...ni, name: e.target.value })}
            />
            <TextField
              label={t('inv.sku')}
              hint={t('common.optional')}
              value={ni.sku}
              onChange={(e) => setNi({ ...ni, sku: e.target.value })}
            />
            <SelectField
              label={t('inv.kind')}
              options={['consumable', 'asset'].map((k) => ({
                value: k,
                label: t(`inv.k.${k}` as 'inv.k.asset'),
              }))}
              value={ni.kind}
              onChange={(e) => setNi({ ...ni, kind: e.target.value })}
            />
            <TextField
              label={t('inv.unit')}
              value={ni.unit}
              onChange={(e) => setNi({ ...ni, unit: e.target.value })}
            />
            <TextField
              label={t('inv.reorder')}
              type="number"
              min={0}
              value={ni.reorder}
              onChange={(e) => setNi({ ...ni, reorder: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('inv.addItem')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
