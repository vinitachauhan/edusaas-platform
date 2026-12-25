'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { PersonPicker, type PersonHit } from '../../components/person-picker';
import { clock } from '../../lib/hr';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface Device {
  id: string;
  branchId: string;
  name: string;
  kind: 'attendance' | 'gps';
  vendor: string | null;
  vehicleId: string | null;
  keyPrefix: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  unknownCodes7d: number;
}

interface Punch {
  id: string;
  code: string;
  punchedAt: string;
  result: string;
  reason: string | null;
  name: string | null;
}

const seen = (iso: string | null) =>
  iso ? `${dateText(iso.slice(0, 10))} ${clock(iso)}` : t('common.never');

/**
 * Attendance terminals and GPS trackers (ADR 0014 section 1). A device's key is shown
 * once, when it is registered or rotated; afterwards only its first characters.
 */
export function DevicesView() {
  use(browser('Devices belong to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const manage = !!info && can('devices.manage');
  const gpsToo = manage && hasModule('transport') && can('transport.manage');
  const staffToo = manage && can('staff.view');
  const { structure } = useStructure(tenant, manage);
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState('');
  const branch = branchId || branches[0]?.value || '';
  const list = useResource<{ devices: Device[] }>(tenant, manage ? '/v1/devices' : null);
  const vehicles = useResource<{
    vehicles: { id: string; branchId: string; registrationNo: string; archived: boolean }[];
  }>(tenant, gpsToo ? '/v1/transport/vehicles' : null);
  const enrolments = useResource<{
    enrolments: { id: string; code: string; name: string; studentId: string | null }[];
  }>(tenant, manage && branch ? `/v1/devices/enrolments?branchId=${branch}` : null);
  const [unknownOf, setUnknownOf] = useState<string | null>(null);
  const punches = useResource<{ punches: Punch[] }>(
    tenant,
    unknownOf ? `/v1/devices/${unknownOf}/punches?result=unknown_code` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [form, setForm] = useState({ name: '', kind: 'attendance', vendor: '', vehicleId: '' });
  const [key, setKey] = useState<{ name: string; key: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [enrol, setEnrol] = useState<{ code: string; who: PersonHit | null }>({
    code: '',
    who: null,
  });
  if (!tenant) return null;
  const devices = (list.data?.devices ?? []).filter((d) => d.branchId === branch);
  const branchVehicles = (vehicles.data?.vehicles ?? [])
    .filter((v) => v.branchId === branch && !v.archived)
    .map((v) => ({ value: v.id, label: v.registrationNo }));
  const vehicleName = (id: string | null) =>
    vehicles.data?.vehicles.find((v) => v.id === id)?.registrationNo;

  const register = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ device: Device; key: string }>(tenant, '/v1/devices', {
          method: 'POST',
          body: {
            branchId: branch,
            name: form.name,
            kind: form.kind,
            vendor: form.vendor || null,
            vehicleId:
              form.kind === 'gps' ? form.vehicleId || branchVehicles[0]?.value || null : null,
          },
        }),
      undefined,
      async (r) => {
        setKey({ name: r.device.name, key: r.key });
        setCopied(false);
        setForm({ ...form, name: '', vendor: '' });
        await list.reload();
      },
    );
  };

  const rotate = (d: Device) =>
    void run(
      () =>
        regionApi<{ device: Device; key: string }>(tenant, `/v1/devices/${d.id}/rotate`, {
          method: 'POST',
        }),
      undefined,
      async (r) => {
        setKey({ name: r.device.name, key: r.key });
        setCopied(false);
        await list.reload();
      },
    );

  const revoke = (d: Device) => {
    if (!window.confirm(t('dv.confirmRevoke', { name: d.name }))) return;
    void run(
      () => regionApi(tenant, `/v1/devices/${d.id}/revoke`, { method: 'POST' }),
      t('dv.revoked'),
      () => list.reload(),
    );
  };

  const addEnrolment = (e: FormEvent) => {
    e.preventDefault();
    if (!enrol.who) return;
    void run(
      () =>
        regionApi(tenant, '/v1/devices/enrolments', {
          method: 'PUT',
          body: {
            branchId: branch,
            code: enrol.code,
            studentId: enrol.who!.kind === 'student' ? enrol.who!.id : null,
            staffId: enrol.who!.kind === 'staff' ? enrol.who!.id : null,
          },
        }),
      t('dv.enrolled'),
      async () => {
        setEnrol({ code: '', who: null });
        await enrolments.reload();
      },
    );
  };

  const unenrol = (id: string) =>
    void run(
      () => regionApi(tenant, `/v1/devices/enrolments/${id}`, { method: 'DELETE' }),
      t('dv.unenrolled'),
      () => enrolments.reload(),
    );

  return (
    <PageShell title={t('dv.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('dv.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {key && (
        <Alert tone="warning">
          <p style={{ marginTop: 0 }}>{t('dv.keyOnce', { name: key.name })}</p>
          <p>
            <code style={{ wordBreak: 'break-all' }}>{key.key}</code>
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              onClick={() =>
                void navigator.clipboard
                  ?.writeText(key.key)
                  .then(() => setCopied(true))
                  .catch(() => undefined)
              }
            >
              {copied ? t('common.copied') : t('common.copy')}
            </Button>
            <Button variant="secondary" onClick={() => setKey(null)}>
              {t('dv.keySaved')}
            </Button>
          </div>
        </Alert>
      )}

      {manage && branches.length > 1 && (
        <SelectField
          label={t('tr.branch')}
          options={branches}
          value={branch}
          onChange={(e) => setBranchId(e.target.value)}
        />
      )}

      {manage && list.data && (
        <Card title={t('dv.devices')}>
          {devices.length === 0 ? (
            <p>{t('dv.none')}</p>
          ) : (
            <TableRegion label={t('dv.devices')}>
              <thead>
                <tr>
                  <th scope="col">{t('dv.name')}</th>
                  <th scope="col">{t('dv.key')}</th>
                  <th scope="col">{t('dv.lastSeen')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td>
                      {d.name} · {t(`dv.k.${d.kind}` as 'dv.k.gps')}
                      {d.vendor && ` · ${d.vendor}`}
                      {d.vehicleId && vehicleName(d.vehicleId) && ` · ${vehicleName(d.vehicleId)}`}
                      {d.revokedAt && ` · ${t('dv.revokedTag')}`}
                    </td>
                    <td>
                      <code>{d.keyPrefix}…</code>
                    </td>
                    <td>
                      {seen(d.lastSeenAt)}
                      {d.unknownCodes7d > 0 && (
                        <>
                          <br />
                          <Button variant="secondary" onClick={() => setUnknownOf(d.id)}>
                            {t('dv.unknownCodes', { n: d.unknownCodes7d })}
                          </Button>
                        </>
                      )}
                    </td>
                    <td>
                      {!d.revokedAt && (
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          <Button variant="secondary" disabled={busy} onClick={() => rotate(d)}>
                            {t('dv.rotate', { name: d.name })}
                          </Button>
                          <Button variant="danger" disabled={busy} onClick={() => revoke(d)}>
                            {t('dv.revoke', { name: d.name })}
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && unknownOf && punches.data && (
        <Card title={t('dv.unknownTitle')}>
          <p style={{ marginTop: 0 }}>
            {t('dv.unknownHelp')}{' '}
            <Button variant="secondary" onClick={() => setUnknownOf(null)}>
              {t('common.close')}
            </Button>
          </p>
          <TableRegion label={t('dv.unknownTitle')}>
            <thead>
              <tr>
                <th scope="col">{t('dv.code')}</th>
                <th scope="col">{t('dv.punchedAt')}</th>
                <th scope="col">{t('common.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {punches.data.punches.map((p) => (
                <tr key={p.id}>
                  <td>
                    <code>{p.code}</code>
                  </td>
                  <td>{seen(p.punchedAt)}</td>
                  <td>
                    <Button
                      variant="secondary"
                      onClick={() => setEnrol({ code: p.code, who: null })}
                    >
                      {t('dv.enrolCode', { code: p.code })}
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </TableRegion>
        </Card>
      )}

      {manage && (
        <Card title={t('dv.enrolments')}>
          <p style={{ marginTop: 0 }}>{t('dv.enrolHelp')}</p>
          <form onSubmit={addEnrolment}>
            <TextField
              label={t('dv.code')}
              required
              value={enrol.code}
              onChange={(e) => setEnrol({ ...enrol, code: e.target.value })}
            />
            {enrol.who ? (
              <p>
                {enrol.who.name}{' '}
                <Button variant="secondary" onClick={() => setEnrol({ ...enrol, who: null })}>
                  {t('picker.change')}
                </Button>
              </p>
            ) : (
              <PersonPicker
                tenant={tenant}
                kinds={staffToo ? ['student', 'staff'] : ['student']}
                branchId={branch || undefined}
                label={t('dv.findPerson')}
                onPick={(p) => setEnrol({ ...enrol, who: p })}
              />
            )}
            <Button type="submit" disabled={busy || !enrol.who}>
              {t('dv.enrol')}
            </Button>
          </form>
          {(enrolments.data?.enrolments.length ?? 0) > 0 && (
            <TableRegion label={t('dv.enrolments')}>
              <thead>
                <tr>
                  <th scope="col">{t('dv.code')}</th>
                  <th scope="col">{t('dv.person')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {enrolments.data!.enrolments.map((x) => (
                  <tr key={x.id}>
                    <td>
                      <code>{x.code}</code>
                    </td>
                    <td>{x.name}</td>
                    <td>
                      <Button variant="secondary" disabled={busy} onClick={() => unenrol(x.id)}>
                        {t('dv.unenrol', { code: x.code })}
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
        <Card title={t('dv.register')}>
          <form onSubmit={register}>
            <TextField
              label={t('dv.name')}
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <SelectField
              label={t('dv.kind')}
              options={(gpsToo ? ['attendance', 'gps'] : ['attendance']).map((k) => ({
                value: k,
                label: t(`dv.k.${k}` as 'dv.k.gps'),
              }))}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
            />
            <TextField
              label={t('dv.vendor')}
              hint={t('common.optional')}
              value={form.vendor}
              onChange={(e) => setForm({ ...form, vendor: e.target.value })}
            />
            {form.kind === 'gps' && (
              <SelectField
                label={t('tr.vehicle')}
                options={
                  branchVehicles.length
                    ? branchVehicles
                    : [{ value: '', label: t('common.notSet') }]
                }
                value={form.vehicleId || branchVehicles[0]?.value || ''}
                onChange={(e) => setForm({ ...form, vehicleId: e.target.value })}
              />
            )}
            <p>{t('dv.setupHelp')}</p>
            <Button type="submit" disabled={busy || !branch}>
              {t('dv.registerButton')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
