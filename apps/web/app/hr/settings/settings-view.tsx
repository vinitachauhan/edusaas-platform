'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { currentPosition } from '../../../lib/hr';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../parts';

type Mode = 'off' | 'flag' | 'require';

interface Settings {
  settings: { leaveYearStartMonth: number; latesPerHalfDay: number; absentIsLop: boolean };
  tenantWide: boolean;
  branches: {
    id: string;
    name: string;
    geofence: { latitude: number; longitude: number; radiusM: number; mode: Mode } | null;
  }[];
  shifts: {
    id: string;
    branchId: string;
    name: string;
    startsAt: string;
    endsAt: string;
    graceMinutes: number;
    fullDayMinutes: number | null;
  }[];
  leaveTypes: {
    id: string;
    code: string;
    name: string;
    paid: boolean;
    annualDays: number;
    carryForwardMax: number;
    allowHalfDay: boolean;
    active: boolean;
  }[];
}

interface Contract {
  documentId: string;
  title: string;
  expiresOn: string;
  expired: boolean;
  staffId: string;
  name: string;
}

const MONTHS = Array.from({ length: 12 }, (_, i) => ({
  value: String(i + 1),
  label: new Intl.DateTimeFormat(undefined, { month: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, i, 1)),
  ),
}));

/** Leave year, late rules, shifts, check-in locations, leave types and contract expiry. */
export function HrSettingsView() {
  use(browser('HR settings belong to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('hr.manage') && hasModule('hr');
  const s = useResource<Settings>(tenant, allowed ? '/v1/hr/settings' : null);
  const contracts = useResource<{ contracts: Contract[] }>(
    tenant,
    allowed ? '/v1/hr/contracts/expiring' : null,
  );
  const { notice, error, busy, run } = useAction();
  const [general, setGeneral] = useState<Settings['settings'] | null>(null);
  const [shift, setShift] = useState({
    branchId: '',
    name: '',
    startsAt: '09:00',
    endsAt: '17:00',
    grace: '10',
    fullDay: '',
  });
  const [fences, setFences] = useState<
    Record<string, { latitude: string; longitude: string; radiusM: string; mode: Mode }>
  >({});
  const [type, setType] = useState({
    code: '',
    name: '',
    paid: true,
    annualDays: '12',
    carry: '0',
    half: true,
  });
  if (!tenant) return null;
  const d = s.data;
  const g = general ?? d?.settings;
  const branchOf = (id: string) => d?.branches.find((b) => b.id === id)?.name ?? '';

  const saveGeneral = (e: FormEvent) => {
    e.preventDefault();
    if (!g) return;
    void run(
      () => regionApi(tenant, '/v1/hr/settings', { method: 'PUT', body: g }),
      t('hr.saved'),
      () => s.reload(),
    );
  };

  const addShift = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/hr/shifts', {
          method: 'POST',
          body: {
            branchId: shift.branchId || d!.branches[0]!.id,
            name: shift.name,
            startsAt: shift.startsAt,
            endsAt: shift.endsAt,
            graceMinutes: Number(shift.grace || 0),
            fullDayMinutes: shift.fullDay ? Number(shift.fullDay) : null,
          },
        }),
      t('hr.saved'),
      async () => {
        setShift({ ...shift, name: '' });
        await s.reload();
      },
    );
  };

  const archive = (id: string) =>
    void run(
      () => regionApi(tenant, `/v1/hr/shifts/${id}`, { method: 'DELETE' }),
      t('hr.saved'),
      () => s.reload(),
    );

  const fenceOf = (b: Settings['branches'][number]) =>
    fences[b.id] ?? {
      latitude: b.geofence ? String(b.geofence.latitude) : '',
      longitude: b.geofence ? String(b.geofence.longitude) : '',
      radiusM: b.geofence ? String(b.geofence.radiusM) : '150',
      mode: b.geofence?.mode ?? 'off',
    };

  const here = (branchId: string, f: ReturnType<typeof fenceOf>) =>
    void run(async () => {
      const p = await currentPosition();
      if (!p) throw new Error(t('hr.noLocation'));
      setFences({
        ...fences,
        [branchId]: { ...f, latitude: p.latitude.toFixed(6), longitude: p.longitude.toFixed(6) },
      });
    });

  const saveFence = (branchId: string, f: ReturnType<typeof fenceOf>) =>
    void run(
      () =>
        regionApi(tenant, `/v1/hr/branches/${branchId}/geofence`, {
          method: 'PUT',
          body: {
            latitude: Number(f.latitude),
            longitude: Number(f.longitude),
            radiusM: Number(f.radiusM),
            mode: f.mode,
          },
        }),
      t('hr.saved'),
      () => s.reload(),
    );

  const addType = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/hr/leave/types', {
          method: 'POST',
          body: {
            code: type.code.toUpperCase(),
            name: type.name,
            paid: type.paid,
            annualDays: type.paid ? Number(type.annualDays) : 0,
            carryForwardMax: type.paid ? Number(type.carry) : 0,
            allowHalfDay: type.half,
          },
        }),
      t('hr.saved'),
      async () => {
        setType({ ...type, code: '', name: '' });
        await s.reload();
      },
    );
  };

  const toggleType = (lt: Settings['leaveTypes'][number]) =>
    void run(
      () =>
        regionApi(tenant, `/v1/hr/leave/types/${lt.id}`, {
          method: 'PUT',
          body: {
            code: lt.code,
            name: lt.name,
            paid: lt.paid,
            annualDays: lt.annualDays,
            carryForwardMax: lt.carryForwardMax,
            allowHalfDay: lt.allowHalfDay,
            active: !lt.active,
          },
        }),
      t('hr.saved'),
      () => s.reload(),
    );

  return (
    <PageShell title={t('hr.settingsTitle')}>
      <p>
        <Link href="/hr">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('hr.settingsTitle')}</h1>
      {(tenantError || s.error) && <Alert tone="error">{tenantError ?? s.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {d && g && d.tenantWide && (
        <Card title={t('hr.general')}>
          <form onSubmit={saveGeneral}>
            <SelectField
              label={t('hr.leaveYearStart')}
              value={String(g.leaveYearStartMonth)}
              onChange={(e) => setGeneral({ ...g, leaveYearStartMonth: Number(e.target.value) })}
              options={MONTHS}
            />
            <TextField
              label={t('hr.latesPerHalfDay')}
              type="number"
              min={0}
              max={31}
              value={String(g.latesPerHalfDay)}
              onChange={(e) => setGeneral({ ...g, latesPerHalfDay: Number(e.target.value || 0) })}
              style={{ maxWidth: 160 }}
            />
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
              <input
                type="checkbox"
                checked={g.absentIsLop}
                onChange={(e) => setGeneral({ ...g, absentIsLop: e.target.checked })}
              />
              {t('hr.absentIsLop')}
            </label>
            <Button type="submit" disabled={busy}>
              {t('hr.save')}
            </Button>
          </form>
        </Card>
      )}

      {d && (
        <Card title={t('hr.shifts')}>
          {!d.shifts.length && <p>{t('hr.noShifts')}</p>}
          {!!d.shifts.length && (
            <TableRegion label={t('hr.shifts')}>
              <thead>
                <tr>
                  <th scope="col">{t('hr.shiftName')}</th>
                  <th scope="col">{t('hr.branch')}</th>
                  <th scope="col">{t('hr.startsAt')}</th>
                  <th scope="col">{t('hr.endsAt')}</th>
                  <th scope="col">{t('hr.grace')}</th>
                  <th scope="col">
                    <span className="eds-sr-only">{t('hr.archive')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {d.shifts.map((x) => (
                  <tr key={x.id}>
                    <td>{x.name}</td>
                    <td>{branchOf(x.branchId)}</td>
                    <td>{x.startsAt}</td>
                    <td>{x.endsAt}</td>
                    <td>{x.graceMinutes}</td>
                    <td>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => archive(x.id)}
                        aria-label={`${t('hr.archive')} ${x.name}`}
                      >
                        {t('hr.archive')}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          {!!d.branches.length && (
            <form onSubmit={addShift} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 18 }}>{t('hr.addShift')}</h3>
              <SelectField
                label={t('hr.branch')}
                value={shift.branchId || d.branches[0]!.id}
                onChange={(e) => setShift({ ...shift, branchId: e.target.value })}
                options={d.branches.map((b) => ({ value: b.id, label: b.name }))}
              />
              <TextField
                label={t('hr.shiftName')}
                required
                maxLength={80}
                value={shift.name}
                onChange={(e) => setShift({ ...shift, name: e.target.value })}
              />
              <TextField
                label={t('hr.startsAt')}
                type="time"
                required
                value={shift.startsAt}
                onChange={(e) => setShift({ ...shift, startsAt: e.target.value })}
              />
              <TextField
                label={t('hr.endsAt')}
                type="time"
                required
                value={shift.endsAt}
                onChange={(e) => setShift({ ...shift, endsAt: e.target.value })}
              />
              <TextField
                label={t('hr.grace')}
                type="number"
                min={0}
                max={240}
                value={shift.grace}
                onChange={(e) => setShift({ ...shift, grace: e.target.value })}
              />
              <TextField
                label={t('hr.fullDay')}
                type="number"
                min={30}
                max={1440}
                value={shift.fullDay}
                onChange={(e) => setShift({ ...shift, fullDay: e.target.value })}
              />
              <Button type="submit" disabled={busy || !shift.name}>
                {t('hr.addShift')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {d && (
        <Card title={t('hr.geofence')}>
          {d.branches.map((b) => {
            const f = fenceOf(b);
            const set = (patch: Partial<typeof f>) =>
              setFences({ ...fences, [b.id]: { ...f, ...patch } });
            return (
              <fieldset
                key={b.id}
                style={{
                  border: '1px solid var(--eds-color-border)',
                  borderRadius: 8,
                  marginBottom: 16,
                  minWidth: 0,
                }}
              >
                <legend style={{ fontWeight: 600 }}>{b.name}</legend>
                <SelectField
                  label={t('hr.mode')}
                  value={f.mode}
                  onChange={(e) => set({ mode: e.target.value as Mode })}
                  options={(['off', 'flag', 'require'] as const).map((m) => ({
                    value: m,
                    label: t(`hr.mode.${m}`),
                  }))}
                />
                <TextField
                  label={t('hr.latitude')}
                  inputMode="decimal"
                  value={f.latitude}
                  onChange={(e) => set({ latitude: e.target.value })}
                />
                <TextField
                  label={t('hr.longitude')}
                  inputMode="decimal"
                  value={f.longitude}
                  onChange={(e) => set({ longitude: e.target.value })}
                />
                <TextField
                  label={t('hr.radius')}
                  type="number"
                  min={20}
                  max={5000}
                  value={f.radiusM}
                  onChange={(e) => set({ radiusM: e.target.value })}
                />
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Button variant="secondary" disabled={busy} onClick={() => here(b.id, f)}>
                    {t('hr.useMyLocation')}
                  </Button>
                  <Button
                    disabled={busy || !f.latitude || !f.longitude}
                    onClick={() => saveFence(b.id, f)}
                  >
                    {t('hr.save')}
                  </Button>
                </div>
              </fieldset>
            );
          })}
        </Card>
      )}

      {d && (
        <Card title={t('hr.leaveTypes')}>
          {!!d.leaveTypes.length && (
            <TableRegion label={t('hr.leaveTypes')}>
              <thead>
                <tr>
                  <th scope="col">{t('hr.code')}</th>
                  <th scope="col">{t('hr.type')}</th>
                  <th scope="col">{t('hr.paid')}</th>
                  <th scope="col">{t('hr.annualDays')}</th>
                  <th scope="col">{t('hr.carryMax')}</th>
                  <th scope="col">{t('hr.active')}</th>
                </tr>
              </thead>
              <tbody>
                {d.leaveTypes.map((lt) => (
                  <tr key={lt.id}>
                    <td>{lt.code}</td>
                    <td>{lt.name}</td>
                    <td>{lt.paid ? t('hr.yes') : t('hr.no')}</td>
                    <td>{lt.annualDays}</td>
                    <td>{lt.carryForwardMax}</td>
                    <td>
                      {d.tenantWide ? (
                        <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input
                            type="checkbox"
                            checked={lt.active}
                            disabled={busy}
                            onChange={() => toggleType(lt)}
                          />
                          <span className="eds-sr-only">
                            {t('hr.active')}: {lt.name}
                          </span>
                        </label>
                      ) : lt.active ? (
                        t('hr.yes')
                      ) : (
                        t('hr.no')
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          {d.tenantWide && (
            <form onSubmit={addType} style={{ marginTop: 16 }}>
              <h3 style={{ fontSize: 18 }}>{t('hr.addType')}</h3>
              <TextField
                label={t('hr.code')}
                required
                maxLength={12}
                value={type.code}
                onChange={(e) => setType({ ...type, code: e.target.value })}
              />
              <TextField
                label={t('hr.type')}
                required
                maxLength={80}
                value={type.name}
                onChange={(e) => setType({ ...type, name: e.target.value })}
              />
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
                <input
                  type="checkbox"
                  checked={type.paid}
                  onChange={(e) => setType({ ...type, paid: e.target.checked })}
                />
                {t('hr.paid')}
              </label>
              {type.paid && (
                <>
                  <TextField
                    label={t('hr.annualDays')}
                    type="number"
                    min={0}
                    max={366}
                    step={0.5}
                    value={type.annualDays}
                    onChange={(e) => setType({ ...type, annualDays: e.target.value })}
                  />
                  <TextField
                    label={t('hr.carryMax')}
                    type="number"
                    min={0}
                    max={366}
                    step={0.5}
                    value={type.carry}
                    onChange={(e) => setType({ ...type, carry: e.target.value })}
                  />
                </>
              )}
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
                <input
                  type="checkbox"
                  checked={type.half}
                  onChange={(e) => setType({ ...type, half: e.target.checked })}
                />
                {t('hr.allowHalf')}
              </label>
              <Button type="submit" disabled={busy || !type.code || !type.name}>
                {t('hr.addType')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {contracts.data && (
        <Card title={t('hr.contracts')}>
          {!contracts.data.contracts.length && <p>{t('hr.noContracts')}</p>}
          <ul>
            {contracts.data.contracts.map((c) => (
              <li key={c.documentId}>
                <Link href={`/hr/staff?id=${c.staffId}`}>{c.name}</Link>: {c.title} ·{' '}
                {t(c.expired ? 'hr.expired' : 'hr.expires', { date: dateText(c.expiresOn) })}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </PageShell>
  );
}
