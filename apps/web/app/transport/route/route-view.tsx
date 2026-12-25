'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { PersonPicker, type PersonHit } from '../../../components/person-picker';
import { toMinor } from '../../../lib/fees';
import { currentPosition } from '../../../lib/hr';
import { money } from '../../../lib/money';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import type { RouteDetail, Stop } from '../../../lib/transport';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';
import { directionLabel } from '../transport-view';

interface StopDraft {
  id?: string;
  name: string;
  latitude: string;
  longitude: string;
  radiusM: string;
  pickupTime: string;
  dropTime: string;
  fee: string;
}

const draftOf = (s: Stop): StopDraft => ({
  id: s.id,
  name: s.name,
  latitude: String(s.latitude),
  longitude: String(s.longitude),
  radiusM: String(s.radiusM),
  pickupTime: s.pickupTime ?? '',
  dropTime: s.dropTime ?? '',
  fee: s.feeMinor === null ? '' : String(s.feeMinor / 100),
});

const today = () => new Date().toLocaleDateString('en-CA');

/** One route: its stops, riders, billing and today's trips (ADR 0014 sections 2 and 3). */
export function RouteView() {
  use(browser('Transport belongs to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, error: tenantError } = useTenant();
  const r = useResource<RouteDetail>(tenant, id ? `/v1/transport/routes/${id}` : null);
  const d = r.data;
  const manage = d?.access === 'manage';
  const vehicles = useResource<{
    vehicles: { id: string; branchId: string; registrationNo: string; archived: boolean }[];
  }>(tenant, manage ? '/v1/transport/vehicles' : null);
  const crew = useResource<{ staff: { id: string; name: string; employeeNo: string | null }[] }>(
    tenant,
    manage && d ? `/v1/transport/crew?branchId=${d.route.branchId}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [formDraft, setForm] = useState<null | {
    name: string;
    code: string;
    vehicleId: string;
    driverStaffId: string;
    attendantStaffId: string;
    fee: string;
  }>(null);
  const [stopsDraft, setStops] = useState<StopDraft[] | null>(null);
  const [assign, setAssign] = useState<{
    student: PersonHit | null;
    stopId: string;
    direction: string;
    startsOn: string;
  }>({ student: null, stopId: '', direction: 'both', startsOn: today() });
  const [bill, setBill] = useState({ periodLabel: '', dueOn: '' });
  const [billed, setBilled] = useState<string | null>(null);

  if (!tenant) return null;
  // Edits live in a draft; until the first edit (and after each save) the form shows the route as loaded.
  const form =
    formDraft ??
    (d
      ? {
          name: d.route.name,
          code: d.route.code ?? '',
          vehicleId: d.route.vehicleId ?? '',
          driverStaffId: d.route.driverStaffId ?? '',
          attendantStaffId: d.route.attendantStaffId ?? '',
          fee: d.route.feeMinor ? String(d.route.feeMinor / 100) : '',
        }
      : null);
  const stops = stopsDraft ?? d?.stops.map(draftOf) ?? null;
  const currency = info?.tenant.currency ?? 'INR';
  const stopName = (sid: string) => d?.stops.find((s) => s.id === sid)?.name ?? '';

  const saveRoute = (e: FormEvent) => {
    e.preventDefault();
    if (!d || !form) return;
    void run(
      () =>
        regionApi(tenant, `/v1/transport/routes/${d.route.id}`, {
          method: 'PUT',
          body: {
            branchId: d.route.branchId,
            name: form.name,
            code: form.code || null,
            vehicleId: form.vehicleId || null,
            driverStaffId: form.driverStaffId || null,
            attendantStaffId: form.attendantStaffId || null,
            feeMinor: form.fee ? (toMinor(form.fee) ?? 0) : 0,
          },
        }),
      t('common.saved'),
      async () => {
        setForm(null);
        await r.reload();
      },
    );
  };

  const saveStops = (e: FormEvent) => {
    e.preventDefault();
    if (!d || !stops) return;
    void run(
      () =>
        regionApi(tenant, `/v1/transport/routes/${d.route.id}/stops`, {
          method: 'PUT',
          body: {
            stops: stops.map((s) => ({
              id: s.id,
              name: s.name,
              latitude: Number(s.latitude),
              longitude: Number(s.longitude),
              radiusM: Number(s.radiusM) || 150,
              pickupTime: s.pickupTime || null,
              dropTime: s.dropTime || null,
              feeMinor: s.fee ? toMinor(s.fee) : null,
            })),
          },
        }),
      t('tr.stopsSaved'),
      async () => {
        setStops(null);
        await r.reload();
      },
    );
  };

  const setStop = (i: number, patch: Partial<StopDraft>) =>
    setStops(stops!.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  const moveStop = (i: number, by: -1 | 1) => {
    const next = [...stops!];
    const [s] = next.splice(i, 1);
    next.splice(i + by, 0, s!);
    setStops(next);
  };
  const here = (i: number) =>
    void run(async () => {
      const p = await currentPosition();
      if (!p) throw new ApiError(0, 'no_location', t('tr.noLocation'));
      setStop(i, { latitude: p.latitude.toFixed(6), longitude: p.longitude.toFixed(6) });
    });

  const addRider = (e: FormEvent) => {
    e.preventDefault();
    if (!d || !assign.student) return;
    void run(
      () =>
        regionApi(tenant, '/v1/transport/assignments', {
          method: 'POST',
          body: {
            studentId: assign.student!.id,
            routeId: d.route.id,
            stopId: assign.stopId || d.stops[0]?.id,
            direction: assign.direction,
            startsOn: assign.startsOn,
          },
        }),
      t('tr.riderAdded'),
      async () => {
        setAssign({ ...assign, student: null });
        await r.reload();
      },
    );
  };

  const endRider = (assignmentId: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/transport/assignments/${assignmentId}/end`, {
          method: 'POST',
          body: { endsOn: today() },
        }),
      t('tr.riderEnded'),
      () => r.reload(),
    );

  const raiseBill = (e: FormEvent) => {
    e.preventDefault();
    if (!d) return;
    void run(
      () =>
        regionApi<{ created: number; skipped: number; totalMinor: number }>(
          tenant,
          `/v1/transport/routes/${d.route.id}/bill`,
          { method: 'POST', body: bill },
        ),
      undefined,
    ).then((out) => {
      if (out)
        setBilled(
          t('tr.billed', {
            created: out.created,
            skipped: out.skipped,
            total: money(out.totalMinor, currency),
          }),
        );
    });
  };

  const startTrip = (direction: 'pickup' | 'drop') =>
    void run(
      () =>
        regionApi(tenant, '/v1/transport/trips', {
          method: 'POST',
          body: { routeId: d!.route.id, direction },
        }),
      t('tr.tripStarted'),
      () => r.reload(),
    );
  const endTrip = (tripId: string, cancel = false) =>
    void run(
      () =>
        regionApi(tenant, `/v1/transport/trips/${tripId}/end`, {
          method: 'POST',
          body: { cancel },
        }),
      cancel ? t('tr.tripCancelled') : t('tr.tripEnded'),
      () => r.reload(),
    );

  const branchVehicles = (vehicles.data?.vehicles ?? [])
    .filter(
      (v) => d && v.branchId === d.route.branchId && (!v.archived || v.id === d.route.vehicleId),
    )
    .map((v) => ({ value: v.id, label: v.registrationNo }));
  const staffOptions = [
    { value: '', label: t('common.notSet') },
    ...(crew.data?.staff ?? []).map((s) => ({
      value: s.id,
      label: s.employeeNo ? `${s.name} · ${s.employeeNo}` : s.name,
    })),
  ];

  return (
    <PageShell title={d?.route.name ?? t('tr.routeTitle')}>
      <p>
        <Link href="/transport">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{d?.route.name ?? t('tr.routeTitle')}</h1>
      {(tenantError || r.error) && <Alert tone="error">{tenantError ?? r.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      <div aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {billed && <Alert tone="success">{billed}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {d && (
        <Card title={t('tr.about')}>
          <dl
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, max-content) 1fr',
              gap: '4px 16px',
              margin: 0,
            }}
          >
            <dt>{t('tr.vehicle')}</dt>
            <dd style={{ margin: 0 }}>
              {d.vehicle
                ? `${d.vehicle.registrationNo} · ${t(`tr.vk.${d.vehicle.kind}` as 'tr.vk.bus')}`
                : t('common.notSet')}
            </dd>
            <dt>{t('tr.driver')}</dt>
            <dd style={{ margin: 0 }}>
              {d.driver ? (
                <>
                  {d.driver.name}
                  {d.driver.phone && (
                    <>
                      {' · '}
                      <a href={`tel:${d.driver.phone}`}>{d.driver.phone}</a>
                    </>
                  )}
                </>
              ) : (
                t('common.notSet')
              )}
            </dd>
            <dt>{t('tr.attendant')}</dt>
            <dd style={{ margin: 0 }}>
              {d.attendant ? (
                <>
                  {d.attendant.name}
                  {d.attendant.phone && (
                    <>
                      {' · '}
                      <a href={`tel:${d.attendant.phone}`}>{d.attendant.phone}</a>
                    </>
                  )}
                </>
              ) : (
                t('common.notSet')
              )}
            </dd>
          </dl>
        </Card>
      )}

      {d && (
        <Card title={t('tr.today')}>
          {d.today.length === 0 && <p>{t('tr.noTripsToday')}</p>}
          <ul style={{ paddingLeft: 20 }}>
            {d.today.map((trip) => (
              <li key={trip.id} style={{ marginBottom: 8 }}>
                {directionLabel(trip.direction)} · {t(`tr.ts.${trip.status}` as 'tr.ts.running')}{' '}
                <Link href={`/transport/live?trip=${trip.id}`}>{t('tr.openLive')}</Link>
                {manage && trip.status === 'running' && (
                  <>
                    {' '}
                    <Button variant="secondary" disabled={busy} onClick={() => endTrip(trip.id)}>
                      {t('tr.endTrip')}
                    </Button>{' '}
                    <Button variant="danger" disabled={busy} onClick={() => endTrip(trip.id, true)}>
                      {t('tr.cancelTrip')}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
          {manage && (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {(['pickup', 'drop'] as const)
                .filter((dir) => !d.today.some((x) => x.direction === dir))
                .map((dir) => (
                  <Button
                    key={dir}
                    variant="secondary"
                    disabled={busy}
                    onClick={() => startTrip(dir)}
                  >
                    {t('tr.startFromConsole', { direction: directionLabel(dir) })}
                  </Button>
                ))}
            </div>
          )}
        </Card>
      )}

      {d && !manage && d.stops.length > 0 && (
        <Card title={t('tr.stops')}>
          <ol style={{ paddingLeft: 20, margin: 0 }}>
            {d.stops.map((s) => (
              <li key={s.id}>
                {s.name}
                {s.pickupTime && ` · ${t('tr.dir.pickup')} ${s.pickupTime}`}
                {s.dropTime && ` · ${t('tr.dir.drop')} ${s.dropTime}`}
              </li>
            ))}
          </ol>
        </Card>
      )}

      {manage && stops && (
        <Card title={t('tr.stops')}>
          <form onSubmit={saveStops}>
            {stops.length === 0 && <p>{t('tr.noStops')}</p>}
            {stops.map((s, i) => (
              <fieldset
                key={s.id ?? `new-${i}`}
                style={{
                  marginBottom: 16,
                  border: '1px solid var(--eds-color-border)',
                  padding: 12,
                }}
              >
                <legend>{t('tr.stopN', { n: i + 1 })}</legend>
                <TextField
                  label={t('tr.stopName')}
                  required
                  value={s.name}
                  onChange={(e) => setStop(i, { name: e.target.value })}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <TextField
                    label={t('tr.latitude')}
                    required
                    inputMode="decimal"
                    value={s.latitude}
                    onChange={(e) => setStop(i, { latitude: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 140px' }}
                  />
                  <TextField
                    label={t('tr.longitude')}
                    required
                    inputMode="decimal"
                    value={s.longitude}
                    onChange={(e) => setStop(i, { longitude: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 140px' }}
                  />
                  <TextField
                    label={t('tr.radius')}
                    type="number"
                    min={20}
                    max={2000}
                    value={s.radiusM}
                    onChange={(e) => setStop(i, { radiusM: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 100px' }}
                  />
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <TextField
                    label={t('tr.pickupTime')}
                    type="time"
                    value={s.pickupTime}
                    onChange={(e) => setStop(i, { pickupTime: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 120px' }}
                  />
                  <TextField
                    label={t('tr.dropTime')}
                    type="time"
                    value={s.dropTime}
                    onChange={(e) => setStop(i, { dropTime: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 120px' }}
                  />
                  <TextField
                    label={t('tr.stopFee')}
                    hint={t('tr.stopFeeHint')}
                    inputMode="decimal"
                    value={s.fee}
                    onChange={(e) => setStop(i, { fee: e.target.value })}
                    style={{ minWidth: 0, flex: '1 1 120px' }}
                  />
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button variant="secondary" onClick={() => here(i)} disabled={busy}>
                    {t('tr.useMyLocation')}
                  </Button>
                  <Button variant="secondary" onClick={() => moveStop(i, -1)} disabled={i === 0}>
                    {t('tr.moveUp')}
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => moveStop(i, 1)}
                    disabled={i === stops.length - 1}
                  >
                    {t('tr.moveDown')}
                  </Button>
                  <Button
                    variant="danger"
                    onClick={() => setStops(stops.filter((_, j) => j !== i))}
                  >
                    {t('common.remove')}
                  </Button>
                </div>
              </fieldset>
            ))}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                onClick={() =>
                  setStops([
                    ...stops,
                    {
                      name: '',
                      latitude: '',
                      longitude: '',
                      radiusM: '150',
                      pickupTime: '',
                      dropTime: '',
                      fee: '',
                    },
                  ])
                }
              >
                {t('tr.addStop')}
              </Button>
              <Button type="submit" disabled={busy}>
                {t('tr.saveStops')}
              </Button>
            </div>
          </form>
        </Card>
      )}

      {d && d.access !== 'family' && (
        <Card title={t('tr.riders')}>
          {d.riders.length === 0 ? (
            <p>{t('tr.noRiders')}</p>
          ) : (
            <TableRegion label={t('tr.riders')}>
              <thead>
                <tr>
                  <th scope="col">{t('tr.student')}</th>
                  <th scope="col">{t('tr.stop')}</th>
                  <th scope="col">{t('tr.direction')}</th>
                  {manage && <th scope="col">{t('common.actions')}</th>}
                </tr>
              </thead>
              <tbody>
                {d.riders.map((a) => (
                  <tr key={a.assignmentId}>
                    <td>
                      {a.name}
                      {a.admissionNo && ` · ${a.admissionNo}`}
                    </td>
                    <td>{stopName(a.stopId)}</td>
                    <td>{directionLabel(a.direction)}</td>
                    {manage && (
                      <td>
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => endRider(a.assignmentId)}
                        >
                          {t('tr.endRide', { name: a.name })}
                        </Button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          {manage && d.stops.length > 0 && (
            <form onSubmit={addRider} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 17 }}>{t('tr.addRider')}</h3>
              {assign.student ? (
                <p>
                  {assign.student.name}{' '}
                  <Button
                    variant="secondary"
                    onClick={() => setAssign({ ...assign, student: null })}
                  >
                    {t('picker.change')}
                  </Button>
                </p>
              ) : (
                <PersonPicker
                  tenant={tenant}
                  label={t('tr.findStudent')}
                  branchId={d.route.branchId}
                  onPick={(p) => setAssign({ ...assign, student: p })}
                />
              )}
              <SelectField
                label={t('tr.stop')}
                options={d.stops.map((s) => ({ value: s.id, label: s.name }))}
                value={assign.stopId || d.stops[0]!.id}
                onChange={(e) => setAssign({ ...assign, stopId: e.target.value })}
              />
              <SelectField
                label={t('tr.direction')}
                options={['both', 'pickup', 'drop'].map((x) => ({
                  value: x,
                  label: directionLabel(x),
                }))}
                value={assign.direction}
                onChange={(e) => setAssign({ ...assign, direction: e.target.value })}
              />
              <TextField
                label={t('tr.startsOn')}
                type="date"
                required
                value={assign.startsOn}
                onChange={(e) => setAssign({ ...assign, startsOn: e.target.value })}
              />
              <Button type="submit" disabled={busy || !assign.student}>
                {t('tr.assign')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {manage && form && (
        <Card title={t('tr.settings')}>
          <form onSubmit={saveRoute}>
            <TextField
              label={t('tr.routeName')}
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <TextField
              label={t('tr.code')}
              hint={t('common.optional')}
              value={form.code}
              onChange={(e) => setForm({ ...form, code: e.target.value })}
            />
            <SelectField
              label={t('tr.vehicle')}
              options={[{ value: '', label: t('common.notSet') }, ...branchVehicles]}
              value={form.vehicleId}
              onChange={(e) => setForm({ ...form, vehicleId: e.target.value })}
            />
            <SelectField
              label={t('tr.driver')}
              options={staffOptions}
              value={form.driverStaffId}
              onChange={(e) => setForm({ ...form, driverStaffId: e.target.value })}
            />
            <SelectField
              label={t('tr.attendant')}
              options={staffOptions}
              value={form.attendantStaffId}
              onChange={(e) => setForm({ ...form, attendantStaffId: e.target.value })}
            />
            <TextField
              label={t('tr.feePerPeriod')}
              hint={t('tr.feeHint')}
              inputMode="decimal"
              value={form.fee}
              onChange={(e) => setForm({ ...form, fee: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
          </form>
        </Card>
      )}

      {manage && (
        <Card title={t('tr.bill')}>
          <p style={{ marginTop: 0 }}>{t('tr.billHelp')}</p>
          <form onSubmit={raiseBill}>
            <TextField
              label={t('tr.period')}
              hint={t('tr.periodHint')}
              required
              value={bill.periodLabel}
              onChange={(e) => setBill({ ...bill, periodLabel: e.target.value })}
            />
            <TextField
              label={t('tr.dueOn')}
              type="date"
              required
              value={bill.dueOn}
              onChange={(e) => setBill({ ...bill, dueOn: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('tr.raiseInvoices')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
