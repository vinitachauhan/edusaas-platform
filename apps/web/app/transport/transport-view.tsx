'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { toMinor } from '../../lib/fees';
import { money } from '../../lib/money';
import { branchOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import type { RouteSummary } from '../../lib/transport';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Vehicle {
  id: string;
  branchId: string;
  registrationNo: string;
  kind: string;
  capacity: number;
  archived: boolean;
}

interface MyChild {
  studentId: string;
  name: string;
  routeId: string;
  routeName: string;
  stopName: string;
  pickupTime: string | null;
  dropTime: string | null;
  direction: 'both' | 'pickup' | 'drop';
  runningTrips: { id: string; direction: 'pickup' | 'drop'; startedAt: string }[];
}

export const directionLabel = (d: string) => t(`tr.dir.${d}` as 'tr.dir.pickup');

/** Transport (ADR 0014): vehicles and routes for managers; each child's bus for families. */
export function TransportView() {
  use(browser('Transport belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('transport');
  const manage = on && can('transport.manage');
  const view = on && can('transport.view');
  const track = on && can('transport.track');
  const { structure } = useStructure(tenant, manage);
  const vehicles = useResource<{ vehicles: Vehicle[] }>(
    tenant,
    manage ? '/v1/transport/vehicles' : null,
  );
  const routes = useResource<{ routes: (RouteSummary & { riders: number; access: string })[] }>(
    tenant,
    view ? '/v1/transport/routes' : null,
  );
  const mine = useResource<{ children: MyChild[] }>(tenant, view ? '/v1/transport/mine' : null);
  const { notice, error, busy, run } = useAction();
  const [vf, setVf] = useState({ branchId: '', registrationNo: '', kind: 'bus', capacity: '40' });
  const [rf, setRf] = useState({ branchId: '', name: '', code: '', vehicleId: '', fee: '' });
  if (!tenant) return null;
  const currency = info?.tenant.currency ?? 'INR';
  const branches = branchOptions(structure);
  const branchOf = (id: string) => branches.find((b) => b.value === id)?.label ?? '';

  const addVehicle = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/transport/vehicles', {
          method: 'POST',
          body: {
            branchId: vf.branchId || branches[0]?.value,
            registrationNo: vf.registrationNo,
            kind: vf.kind,
            capacity: Number(vf.capacity),
          },
        }),
      t('tr.vehicleAdded'),
      async () => {
        setVf({ ...vf, registrationNo: '' });
        await vehicles.reload();
      },
    );
  };

  const addRoute = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ route: RouteSummary }>(tenant, '/v1/transport/routes', {
          method: 'POST',
          body: {
            branchId: rf.branchId || branches[0]?.value,
            name: rf.name,
            code: rf.code || null,
            vehicleId: rf.vehicleId || null,
            feeMinor: rf.fee ? (toMinor(rf.fee) ?? 0) : 0,
          },
        }),
      t('tr.routeAdded'),
      async () => {
        setRf({ ...rf, name: '', code: '', fee: '' });
        await routes.reload();
      },
    );
  };

  const branchId = rf.branchId || branches[0]?.value;
  const vehicleOptions = (vehicles.data?.vehicles ?? [])
    .filter((v) => !v.archived && v.branchId === branchId)
    .map((v) => ({ value: v.id, label: v.registrationNo }));

  return (
    <PageShell title={t('tr.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('tr.title')}</h1>
      {(tenantError || routes.error) && <Alert tone="error">{tenantError ?? routes.error}</Alert>}
      {info && !view && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {track && (
        <p>
          <Link href="/transport/drive">{t('tr.driveLink')}</Link>
        </p>
      )}

      {(mine.data?.children.length ?? 0) > 0 && (
        <Card title={t('tr.myChildren')}>
          <ul style={{ paddingLeft: 20, margin: 0 }}>
            {mine.data!.children.map((c) => (
              <li key={c.studentId} style={{ marginBottom: 12 }}>
                <strong>{c.name}</strong>: {c.routeName} · {t('tr.stop')} {c.stopName}
                {c.pickupTime && ` · ${t('tr.dir.pickup')} ${c.pickupTime}`}
                {c.dropTime && ` · ${t('tr.dir.drop')} ${c.dropTime}`}
                <br />
                {c.runningTrips.length ? (
                  c.runningTrips.map((trip) => (
                    <Link
                      key={trip.id}
                      href={`/transport/live?trip=${trip.id}`}
                      style={{ marginRight: 16 }}
                    >
                      {t('tr.watchLive', { direction: directionLabel(trip.direction) })}
                    </Link>
                  ))
                ) : (
                  <span>{t('tr.noTripNow')}</span>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}

      {routes.data && routes.data.routes.length > 0 && (
        <Card title={t('tr.routes')}>
          <TableRegion label={t('tr.routes')}>
            <thead>
              <tr>
                <th scope="col">{t('tr.route')}</th>
                <th scope="col">{t('tr.riders')}</th>
                <th scope="col">{t('tr.fee')}</th>
              </tr>
            </thead>
            <tbody>
              {routes.data.routes.map((r) => (
                <tr key={r.id}>
                  <td>
                    <Link href={`/transport/route?id=${r.id}`}>{r.name}</Link>
                    {r.code && ` (${r.code})`}
                    {manage && branches.length > 1 && ` · ${branchOf(r.branchId)}`}
                  </td>
                  <td>{r.access === 'family' ? '–' : r.riders}</td>
                  <td>{money(r.feeMinor, currency)}</td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </Card>
      )}

      {manage && (
        <>
          <Card title={t('tr.newRoute')}>
            <form onSubmit={addRoute}>
              {branches.length > 1 && (
                <SelectField
                  label={t('tr.branch')}
                  options={branches}
                  value={rf.branchId || branches[0]?.value}
                  onChange={(e) => setRf({ ...rf, branchId: e.target.value, vehicleId: '' })}
                />
              )}
              <TextField
                label={t('tr.routeName')}
                required
                value={rf.name}
                onChange={(e) => setRf({ ...rf, name: e.target.value })}
              />
              <TextField
                label={t('tr.code')}
                hint={t('common.optional')}
                value={rf.code}
                onChange={(e) => setRf({ ...rf, code: e.target.value })}
              />
              <SelectField
                label={t('tr.vehicle')}
                options={[{ value: '', label: t('common.notSet') }, ...vehicleOptions]}
                value={rf.vehicleId}
                onChange={(e) => setRf({ ...rf, vehicleId: e.target.value })}
              />
              <TextField
                label={t('tr.feePerPeriod')}
                hint={t('tr.feeHint')}
                inputMode="decimal"
                value={rf.fee}
                onChange={(e) => setRf({ ...rf, fee: e.target.value })}
              />
              <Button type="submit" disabled={busy}>
                {t('tr.addRoute')}
              </Button>
            </form>
          </Card>

          <Card title={t('tr.vehicles')}>
            {vehicles.data && vehicles.data.vehicles.length > 0 && (
              <TableRegion label={t('tr.vehicles')}>
                <thead>
                  <tr>
                    <th scope="col">{t('tr.registration')}</th>
                    <th scope="col">{t('tr.kind')}</th>
                    <th scope="col">{t('tr.capacity')}</th>
                  </tr>
                </thead>
                <tbody>
                  {vehicles.data.vehicles.map((v) => (
                    <tr key={v.id}>
                      <td>
                        {v.registrationNo}
                        {v.archived && ` (${t('common.archived')})`}
                      </td>
                      <td>{t(`tr.vk.${v.kind}` as 'tr.vk.bus')}</td>
                      <td>{v.capacity}</td>
                    </tr>
                  ))}
                </tbody>
              </TableRegion>
            )}
            <form onSubmit={addVehicle} style={{ marginTop: 16 }}>
              {branches.length > 1 && (
                <SelectField
                  label={t('tr.branch')}
                  options={branches}
                  value={vf.branchId || branches[0]?.value}
                  onChange={(e) => setVf({ ...vf, branchId: e.target.value })}
                />
              )}
              <TextField
                label={t('tr.registration')}
                required
                value={vf.registrationNo}
                onChange={(e) => setVf({ ...vf, registrationNo: e.target.value })}
              />
              <SelectField
                label={t('tr.kind')}
                options={['bus', 'van', 'car', 'other'].map((k) => ({
                  value: k,
                  label: t(`tr.vk.${k}` as 'tr.vk.bus'),
                }))}
                value={vf.kind}
                onChange={(e) => setVf({ ...vf, kind: e.target.value })}
              />
              <TextField
                label={t('tr.capacity')}
                type="number"
                min={1}
                max={200}
                required
                value={vf.capacity}
                onChange={(e) => setVf({ ...vf, capacity: e.target.value })}
              />
              <Button type="submit" disabled={busy}>
                {t('tr.addVehicle')}
              </Button>
            </form>
          </Card>
        </>
      )}
    </PageShell>
  );
}
