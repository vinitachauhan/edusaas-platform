'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useCallback, useEffect, useMemo, useState } from 'react';
import { browser } from 'react-dom';
import { dietConflicts, type CanteenFoodType } from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import {
  type CanteenItem,
  type DietClash,
  clashText,
  containsLabel,
  dietLabel,
  newKey,
  payLabel,
  slotLabel,
} from '../../../lib/canteen';
import { describeError } from '../../../lib/errors';
import { money } from '../../../lib/money';
import { branchOptions, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';

interface Person {
  kind: 'student' | 'staff';
  id: string;
  name: string;
  code: string | null;
  allergies: string[];
  diets: string[];
  photoUrl?: string | null;
  wallet: { id: string; balanceMinor: number } | null;
  spentTodayMinor?: number;
  preorders?: { id: string; slot: string; lines: string[] }[];
}

interface RosterEntry {
  id: string;
  studentId: string | null;
  staffId: string | null;
  name: string;
  code: string | null;
  cardUid: string | null;
  balanceMinor: number;
  allergies: string[];
  diets: string[];
}

interface QueuedSale {
  idempotencyKey: string;
  studentId: string | null;
  staffId: string | null;
  payMethod: 'wallet' | 'cash' | 'fee_account';
  lines: { itemId: string; quantity: number }[];
  overrideReason: string | null;
  soldAt: string;
  label: string;
}

const queueKey = (tenantId: string, branchId: string) =>
  `eds.canteen.queue.${tenantId}.${branchId}`;
const rosterKey = (tenantId: string, branchId: string) =>
  `eds.canteen.roster.${tenantId}.${branchId}`;
const itemsKey = (tenantId: string, branchId: string) =>
  `eds.canteen.items.${tenantId}.${branchId}`;
const load = <T,>(k: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const isNetwork = (e: unknown) => e instanceof ApiError && e.code === 'network';

/**
 * The canteen counter (ADR 0016 section 2): find the person, check allergies and diet,
 * sell from the wallet, in cash or on the fee account, and hand out pre-orders. When the
 * connection drops, sales queue on this device and sync once it is back (D15).
 */
export function CounterView() {
  use(browser('The counter belongs to the organisation open in this tab.'));
  const params = useSearchParams();
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('canteen') && can('canteen.sell');
  const currency = info?.tenant.currency ?? 'INR';
  const { structure } = useStructure(tenant, on);
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState('');
  const branch = branchId || branches[0]?.value || '';
  const [counter, setCounter] = useState('Counter 1');
  const live = useResource<{ items: CanteenItem[] }>(
    tenant,
    on && branch ? `/v1/canteen/items?branchId=${branch}` : null,
  );
  const settings = useResource<{ paymentMode: 'prepaid' | 'postpaid' }>(
    tenant,
    on ? '/v1/canteen/settings' : null,
  );
  const prepId = params.get('prep');
  const prep = useResource<{
    menu: { date: string; slot: string };
    totals: { itemId: string; name: string; quantity: number }[];
    orders: { id: string; status: string; holder: string; code: string | null; lines: string[] }[];
  }>(tenant, on && prepId ? `/v1/canteen/menus/${prepId}/prep` : null);

  // What this device keeps for offline use: the items, the roster and the queue.
  const [stored, setStored] = useState(0);
  const [fetchedRoster, setFetchedRoster] = useState<{
    branch: string;
    people: RosterEntry[];
  } | null>(null);
  const [online, setOnline] = useState(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [code, setCode] = useState('');
  const [found, setFound] = useState<Person[]>([]);
  const [person, setPerson] = useState<Person | null>(null);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [payMethod, setPayMethod] = useState<'wallet' | 'cash' | 'fee_account'>('wallet');
  const [clashes, setClashes] = useState<DietClash[]>([]);
  const [reason, setReason] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tid = tenant?.tenantId ?? '';
  const queue = useMemo(
    () => (tid && branch && stored >= 0 ? load<QueuedSale[]>(queueKey(tid, branch), []) : []),
    [tid, branch, stored],
  );
  const cachedItems = useMemo(
    () => (tid && branch ? load<CanteenItem[]>(itemsKey(tid, branch), []) : []),
    [tid, branch],
  );
  const items = live.data?.items ?? cachedItems;
  const roster =
    fetchedRoster?.branch === branch
      ? fetchedRoster.people
      : tid && branch
        ? load<RosterEntry[]>(rosterKey(tid, branch), [])
        : [];
  useEffect(() => {
    if (tid && branch && live.data)
      localStorage.setItem(itemsKey(tid, branch), JSON.stringify(live.data.items));
  }, [tid, branch, live.data]);
  useEffect(() => {
    if (!tenant || !branch || !on) return;
    regionApi<{ people: RosterEntry[] }>(tenant, `/v1/canteen/counter/roster?branchId=${branch}`)
      .then((r) => {
        setFetchedRoster({ branch, people: r.people });
        localStorage.setItem(rosterKey(tenant.tenantId, branch), JSON.stringify(r.people));
      })
      .catch(() => undefined);
  }, [tenant, branch, on]);

  const saveQueue = useCallback(
    (q: QueuedSale[]) => {
      if (tid && branch) localStorage.setItem(queueKey(tid, branch), JSON.stringify(q));
      setStored((n) => n + 1);
    },
    [tid, branch],
  );

  const sync = useCallback(async () => {
    if (!tenant || !branch) return;
    const q = load<QueuedSale[]>(queueKey(tenant.tenantId, branch), []);
    if (!q.length) return;
    setBusy(true);
    try {
      const r = await regionApi<{
        results: { idempotencyKey: string; ok: boolean; status?: string }[];
      }>(tenant, '/v1/canteen/sales/sync', {
        method: 'POST',
        body: {
          branchId: branch,
          counter,
          sales: q.slice(0, 100).map(({ label: _label, ...s }) => s),
        },
      });
      const done = new Set(r.results.filter((x) => x.ok).map((x) => x.idempotencyKey));
      const unpaid = r.results.filter((x) => x.status === 'unpaid').length;
      saveQueue(q.filter((s) => !done.has(s.idempotencyKey)));
      setOnline(true);
      setNotice(
        unpaid ? t('ca.syncedUnpaid', { n: done.size, unpaid }) : t('ca.synced', { n: done.size }),
      );
    } catch (e) {
      if (isNetwork(e)) setOnline(false);
      else setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }, [tenant, branch, counter, saveQueue]);

  useEffect(() => {
    const up = () => {
      setOnline(true);
      void sync();
    };
    const down = () => setOnline(false);
    window.addEventListener('online', up);
    window.addEventListener('offline', down);
    return () => {
      window.removeEventListener('online', up);
      window.removeEventListener('offline', down);
    };
  }, [sync]);

  if (!tenant) return null;
  const postpaid = settings.data?.paymentMode === 'postpaid';
  const sellable = items.filter((i) => i.available);
  const byId = new Map(items.map((i) => [i.id, i]));
  const lines = Object.entries(cart)
    .filter(([, q]) => q > 0)
    .map(([itemId, quantity]) => ({ itemId, quantity }));
  const total = lines.reduce((s, l) => s + (byId.get(l.itemId)?.priceMinor ?? 0) * l.quantity, 0);

  const fromRoster = (r: RosterEntry): Person => ({
    kind: r.studentId ? 'student' : 'staff',
    id: (r.studentId ?? r.staffId)!,
    name: r.name,
    code: r.code,
    allergies: r.allergies,
    diets: r.diets,
    wallet: { id: r.id, balanceMinor: r.balanceMinor },
  });
  const pick = (p: Person) => {
    setPerson(p);
    setFound([]);
    setClashes([]);
    setReason('');
    setPayMethod(p.wallet ? 'wallet' : postpaid && p.kind === 'student' ? 'fee_account' : 'cash');
  };

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const v = code.trim();
    if (!v) return;
    const isName = /\s/.test(v) || /^[a-z]{3,}$/i.test(v);
    try {
      const r = await regionApi<{ people: Person[] }>(
        tenant,
        `/v1/canteen/counter/lookup?branchId=${branch}&${isName ? 'q' : 'code'}=${encodeURIComponent(v)}`,
      );
      setOnline(true);
      if (r.people.length === 1) pick(r.people[0]!);
      else if (r.people.length === 0) setError(t('ca.nobody'));
      else setFound(r.people);
    } catch (err) {
      if (!isNetwork(err)) return setError(describeError(err));
      setOnline(false);
      const low = v.toLowerCase();
      const hits = roster.filter(
        (r) =>
          r.cardUid === v || r.code?.toLowerCase() === low || r.name.toLowerCase().includes(low),
      );
      if (hits.length === 1) pick(fromRoster(hits[0]!));
      else if (hits.length === 0) setError(t('ca.nobodyOffline'));
      else setFound(hits.slice(0, 10).map(fromRoster));
    }
    setCode('');
  };

  const localClashes = (p: Person | null): DietClash[] =>
    !p
      ? []
      : lines.flatMap((l) => {
          const i = byId.get(l.itemId);
          return i
            ? dietConflicts(
                { foodType: i.foodType as CanteenFoodType, contains: i.contains },
                p,
              ).map((c) => ({ ...c, item: i.name }))
            : [];
        });

  const reset = () => {
    setCart({});
    setPerson(null);
    setClashes([]);
    setReason('');
  };

  const queueSale = (override: string | null) => {
    const sale: QueuedSale = {
      idempotencyKey: newKey(),
      studentId: person?.kind === 'student' ? person.id : null,
      staffId: person?.kind === 'staff' ? person.id : null,
      payMethod,
      lines,
      overrideReason: override,
      soldAt: new Date().toISOString(),
      label: `${person?.name ?? t('ca.walkIn')} · ${money(total, currency)}`,
    };
    saveQueue([...load<QueuedSale[]>(queueKey(tenant.tenantId, branch), []), sale]);
    setNotice(t('ca.queued', { label: sale.label }));
    reset();
  };

  const sell = async () => {
    setError(null);
    setNotice(null);
    if (!lines.length) return;
    const override = reason.trim() || null;
    if (!online) {
      const c = localClashes(person);
      if (c.length && !override) return setClashes(c);
      return queueSale(override);
    }
    setBusy(true);
    const key = newKey();
    try {
      const r = await regionApi<{ balanceMinor: number | null }>(tenant, '/v1/canteen/sales', {
        method: 'POST',
        body: {
          branchId: branch,
          counter,
          studentId: person?.kind === 'student' ? person.id : null,
          staffId: person?.kind === 'staff' ? person.id : null,
          payMethod,
          lines,
          idempotencyKey: key,
          overrideReason: override,
        },
      });
      setNotice(
        r.balanceMinor === null
          ? t('ca.sold', { total: money(total, currency) })
          : t('ca.soldBalance', {
              total: money(total, currency),
              balance: money(r.balanceMinor, currency),
            }),
      );
      reset();
      void live.reload();
    } catch (e) {
      if (isNetwork(e)) {
        setOnline(false);
        const c = localClashes(person);
        if (c.length && !override) setClashes(c);
        else queueSale(override);
      } else if (e instanceof ApiError && e.code === 'diet_conflict') {
        setClashes((e.details as { conflicts: DietClash[] }).conflicts);
      } else setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  const collect = async (id: string) => {
    try {
      await regionApi(tenant, `/v1/canteen/preorders/${id}/collect`, { method: 'POST' });
      setNotice(t('ca.handedOver'));
      if (person)
        setPerson({ ...person, preorders: (person.preorders ?? []).filter((p) => p.id !== id) });
      void prep.reload();
    } catch (e) {
      setError(describeError(e));
    }
  };

  const payOptions = [
    ...(person?.wallet ? [{ value: 'wallet', label: payLabel('wallet') }] : []),
    { value: 'cash', label: payLabel('cash') },
    ...(postpaid && person?.kind === 'student'
      ? [{ value: 'fee_account', label: payLabel('fee_account') }]
      : []),
  ];

  return (
    <PageShell title={t('ca.counter')}>
      <p>
        <Link href="/canteen">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ca.counter')}</h1>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      {info && !on && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {!online && <Alert tone="warning">{t('ca.offline')}</Alert>}
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {on && (
        <>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            {branches.length > 1 && (
              <SelectField
                label={t('tr.branch')}
                options={branches}
                value={branch}
                onChange={(e) => setBranchId(e.target.value)}
              />
            )}
            <TextField
              label={t('ca.counterName')}
              maxLength={40}
              value={counter}
              onChange={(e) => setCounter(e.target.value)}
            />
          </div>

          {queue.length > 0 && (
            <Card title={t('ca.queue', { n: queue.length })}>
              <ul>
                {queue.slice(0, 10).map((q) => (
                  <li key={q.idempotencyKey}>{q.label}</li>
                ))}
              </ul>
              <Button disabled={busy} onClick={() => void sync()}>
                {t('ca.syncNow')}
              </Button>
            </Card>
          )}

          {prep.data && (
            <Card
              title={t('ca.prepFor', {
                date: prep.data.menu.date,
                slot: slotLabel(prep.data.menu.slot),
              })}
            >
              <TableRegion label={t('ca.prepTotals')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.itemName')}</th>
                    <th scope="col">{t('ca.quantity')}</th>
                  </tr>
                </thead>
                <tbody>
                  {prep.data.totals.map((x) => (
                    <tr key={x.itemId}>
                      <td>{x.name}</td>
                      <td>{x.quantity}</td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
              <TableRegion label={t('ca.prepOrders')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.person')}</th>
                    <th scope="col">{t('ca.order')}</th>
                    <th scope="col">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {prep.data.orders.map((o) => (
                    <tr key={o.id}>
                      <td>
                        {o.holder}
                        {o.code && ` (${o.code})`}
                      </td>
                      <td>{o.lines.join(', ')}</td>
                      <td>
                        {o.status === 'placed' ? (
                          <Button variant="secondary" onClick={() => void collect(o.id)}>
                            {t('ca.handOver', { name: o.holder })}
                          </Button>
                        ) : (
                          t('ca.collected')
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            </Card>
          )}

          <Card title={t('ca.who')}>
            <form
              onSubmit={(e) => void lookup(e)}
              style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
            >
              <TextField
                label={t('ca.codeOrName')}
                hint={t('ca.codeHint')}
                autoFocus
                autoComplete="off"
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
              <Button type="submit" disabled={busy}>
                {t('ca.find')}
              </Button>
              {person && (
                <Button variant="secondary" onClick={reset}>
                  {t('ca.walkInSale')}
                </Button>
              )}
            </form>
            {found.length > 0 && (
              <ul>
                {found.map((p) => (
                  <li key={p.id}>
                    <Button variant="secondary" onClick={() => pick(p)}>
                      {p.name}
                      {p.code && ` (${p.code})`}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {person && (
              <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
                {person.photoUrl && (
                  <img
                    src={person.photoUrl}
                    alt={t('ca.photoOf', { name: person.name })}
                    width={96}
                    height={96}
                    style={{ objectFit: 'cover', borderRadius: 8 }}
                  />
                )}
                <div>
                  <p style={{ margin: 0, fontSize: 20, fontWeight: 600 }}>
                    {person.name}
                    {person.code && ` (${person.code})`}
                  </p>
                  <p style={{ margin: '4px 0' }}>
                    {person.wallet
                      ? t('ca.balance', { amount: money(person.wallet.balanceMinor, currency) })
                      : t('ca.noWallet')}
                  </p>
                  {(person.allergies.length > 0 || person.diets.length > 0) && (
                    <Alert tone="warning">
                      {person.allergies.length > 0 &&
                        t('ca.allergicTo', {
                          list: person.allergies.map(containsLabel).join(', '),
                        })}
                      {person.allergies.length > 0 && person.diets.length > 0 && ' · '}
                      {person.diets.length > 0 &&
                        t('ca.dietIs', { list: person.diets.map(dietLabel).join(', ') })}
                    </Alert>
                  )}
                  {(person.preorders ?? []).map((p) => (
                    <p key={p.id}>
                      {t('ca.preorderFor', { slot: slotLabel(p.slot), lines: p.lines.join(', ') })}{' '}
                      <Button variant="secondary" onClick={() => void collect(p.id)}>
                        {t('ca.handOver', { name: person.name })}
                      </Button>
                    </p>
                  ))}
                </div>
              </div>
            )}
          </Card>

          <Card title={t('ca.sale')}>
            {sellable.length === 0 ? (
              <p>{t('ca.noItems')}</p>
            ) : (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {sellable.map((i) => (
                  <Button
                    key={i.id}
                    variant="secondary"
                    onClick={() => setCart({ ...cart, [i.id]: (cart[i.id] ?? 0) + 1 })}
                  >
                    {t('ca.addToSale', { name: i.name, price: money(i.priceMinor, currency) })}
                  </Button>
                ))}
              </div>
            )}
            {lines.length > 0 && (
              <TableRegion label={t('ca.sale')}>
                <thead>
                  <tr>
                    <th scope="col">{t('ca.itemName')}</th>
                    <th scope="col">{t('ca.quantity')}</th>
                    <th scope="col">{t('ca.amount')}</th>
                    <th scope="col">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l) => {
                    const i = byId.get(l.itemId)!;
                    return (
                      <tr key={l.itemId}>
                        <td>{i.name}</td>
                        <td>{l.quantity}</td>
                        <td>{money(i.priceMinor * l.quantity, currency)}</td>
                        <td>
                          <Button
                            variant="secondary"
                            onClick={() => setCart({ ...cart, [l.itemId]: l.quantity - 1 })}
                          >
                            {t('ca.removeOne', { name: i.name })}
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </TableRegion>
            )}
            <p style={{ fontSize: 20, fontWeight: 600 }}>
              {t('ca.total', { amount: money(total, currency) })}
            </p>
            <SelectField
              label={t('ca.payWith')}
              options={payOptions}
              value={payMethod}
              onChange={(e) => setPayMethod(e.target.value as typeof payMethod)}
            />
            {clashes.length > 0 && (
              <div role="alert">
                <Alert tone="error">
                  <strong>{t('ca.clashTitle')}</strong>
                  <ul style={{ margin: '4px 0 0' }}>
                    {clashes.map((c, k) => (
                      <li key={k}>{clashText(c)}</li>
                    ))}
                  </ul>
                </Alert>
                <TextField
                  label={t('ca.overrideReason')}
                  hint={t('ca.overrideHint')}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </div>
            )}
            <Button
              disabled={busy || !lines.length || (clashes.length > 0 && reason.trim().length < 3)}
              onClick={() => void sell()}
            >
              {clashes.length > 0
                ? t('ca.sellAnyway')
                : t('ca.sell', { amount: money(total, currency) })}
            </Button>
          </Card>
        </>
      )}
    </PageShell>
  );
}
