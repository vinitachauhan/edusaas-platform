'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { uploadFor, when } from '../../../lib/comms';
import {
  branchOptions,
  downloadFile,
  useAction,
  useResource,
  useStructure,
} from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Visitor {
  id: string;
  name: string;
  phone: string | null;
  purpose: string;
  host: string | null;
  student: string | null;
  idProof: string | null;
  badgeNo: string | null;
  hasPhoto: boolean;
  note: string | null;
  checkedInAt: string;
  checkedOutAt: string | null;
}

/** The visitor log (ADR 0011 §9): check in at the gate, check out, export. */
export function VisitorsView() {
  use(browser('The visitor log belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('visitors.manage');
  const { structure } = useStructure(tenant, allowed);
  const branches = branchOptions(structure);
  const [pick, setPick] = useState('');
  const branchId = pick || branches[0]?.value || '';
  const [inside, setInside] = useState(true);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const qs = new URLSearchParams({
    branchId,
    ...(inside ? { inside: '1' } : {}),
    ...(from ? { from } : {}),
    ...(to ? { to } : {}),
  }).toString();
  const list = useResource<{ visitors: Visitor[] }>(
    tenant,
    allowed && branchId ? `/v1/visitors?${qs}` : null,
  );
  const staff = useResource<{ id: string; fullName: string; status: string }[]>(
    tenant,
    allowed && branchId && can('staff.view') ? `/v1/staff?branchId=${branchId}` : null,
  );
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [purpose, setPurpose] = useState('');
  const [hostStaffId, setHostStaffId] = useState('');
  const [hostText, setHostText] = useState('');
  const [idProof, setIdProof] = useState('');
  const [badgeNo, setBadgeNo] = useState('');
  const [note, setNote] = useState('');
  const [photo, setPhoto] = useState<File | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const checkIn = (e: FormEvent) => {
    e.preventDefault();
    void run(
      async () => {
        const photoFileId = photo ? (await uploadFor(tenant, 'visitor', photo)).fileId : null;
        return regionApi(tenant, '/v1/visitors', {
          method: 'POST',
          body: {
            branchId,
            name,
            phone: phone || null,
            purpose,
            hostStaffId: hostStaffId || null,
            hostText: hostStaffId ? null : hostText || null,
            idProof: idProof || null,
            badgeNo: badgeNo || null,
            note: note || null,
            photoFileId,
          },
        });
      },
      t('visitors.checkedIn', { name }),
      async () => {
        setName('');
        setPhone('');
        setPurpose('');
        setHostStaffId('');
        setHostText('');
        setIdProof('');
        setBadgeNo('');
        setNote('');
        setPhoto(null);
        await list.reload();
      },
    );
  };
  const out = (v: Visitor) =>
    void run(
      () => regionApi(tenant, `/v1/visitors/${v.id}/checkout`, { method: 'POST' }),
      t('visitors.checkedOut', { name: v.name }),
      list.reload,
    );
  const photoOf = (v: Visitor) =>
    void run(
      () => regionApi<{ url: string }>(tenant, `/v1/visitors/${v.id}/photo`),
      undefined,
      (r) => window.open(r.url, '_blank', 'noopener'),
    );
  const exportAs = (format: 'csv' | 'xlsx') =>
    void run(() =>
      downloadFile(tenant, `/v1/visitors?${qs}&format=${format}`, `visitors.${format}`),
    );

  return (
    <PageShell title={t('visitors.title')}>
      <p>
        <Link href="/operations">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('visitors.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {allowed && branches.length > 1 && (
        <SelectField
          label={t('ops.branch')}
          value={branchId}
          onChange={(e) => setPick(e.target.value)}
          options={branches}
        />
      )}
      {allowed && branchId && (
        <>
          <Card title={t('visitors.checkIn')}>
            <form onSubmit={checkIn}>
              <TextField
                label={t('visitors.name')}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={120}
                autoComplete="off"
              />
              <TextField
                label={t('visitors.phone')}
                type="tel"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                maxLength={20}
                autoComplete="off"
              />
              <TextField
                label={t('visitors.purpose')}
                value={purpose}
                onChange={(e) => setPurpose(e.target.value)}
                required
                maxLength={200}
              />
              {staff.data ? (
                <SelectField
                  label={t('visitors.toSee')}
                  value={hostStaffId}
                  onChange={(e) => setHostStaffId(e.target.value)}
                  options={[
                    { value: '', label: t('visitors.someoneElse') },
                    ...staff.data
                      .filter((s) => s.status === 'active')
                      .map((s) => ({ value: s.id, label: s.fullName })),
                  ]}
                />
              ) : null}
              {!hostStaffId && (
                <TextField
                  label={t('visitors.toSeeText')}
                  value={hostText}
                  onChange={(e) => setHostText(e.target.value)}
                  maxLength={120}
                />
              )}
              <TextField
                label={t('visitors.idProof')}
                hint={t('visitors.idProofHint')}
                value={idProof}
                onChange={(e) => setIdProof(e.target.value)}
                maxLength={80}
                autoComplete="off"
              />
              <TextField
                label={t('visitors.badge')}
                value={badgeNo}
                onChange={(e) => setBadgeNo(e.target.value)}
                maxLength={20}
              />
              <TextField
                label={t('visitors.note')}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
              />
              <div style={{ marginBottom: 16 }}>
                <label style={{ fontWeight: 600, display: 'block' }}>
                  {t('visitors.photo')}
                  <input
                    type="file"
                    accept="image/*"
                    capture="user"
                    onChange={(e) => setPhoto(e.target.files?.[0] ?? null)}
                    style={{ display: 'block', marginTop: 4 }}
                  />
                </label>
              </div>
              <Button type="submit" disabled={busy}>
                {t('visitors.checkInIt')}
              </Button>
            </form>
          </Card>

          <h2 style={{ fontSize: 20 }}>{inside ? t('visitors.inside') : t('visitors.log')}</h2>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={{ display: 'inline-flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={inside}
                onChange={(e) => setInside(e.target.checked)}
              />
              {t('visitors.insideOnly')}
            </label>
            <TextField
              label={t('reports.from')}
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
            <TextField
              label={t('reports.to')}
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
            <Button variant="secondary" disabled={busy} onClick={() => exportAs('csv')}>
              {t('reports.csv')}
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => exportAs('xlsx')}>
              {t('reports.xlsx')}
            </Button>
          </div>
          {list.data && !list.data.visitors.length && <p>{t('visitors.none')}</p>}
          {!!list.data?.visitors.length && (
            <div
              role="region"
              aria-label={t('visitors.log')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t('visitors.name')}</th>
                    <th scope="col">{t('visitors.purpose')}</th>
                    <th scope="col">{t('visitors.toSee')}</th>
                    <th scope="col">{t('visitors.in')}</th>
                    <th scope="col">{t('visitors.out')}</th>
                    <th scope="col">{t('common.actions')}</th>
                  </tr>
                </thead>
                <tbody>
                  {list.data.visitors.map((v) => (
                    <tr key={v.id}>
                      <th scope="row">
                        {v.name}
                        {v.badgeNo && <small> · {t('visitors.badgeNo', { no: v.badgeNo })}</small>}
                      </th>
                      <td>{v.purpose}</td>
                      <td>{v.host ?? ''}</td>
                      <td>{when(v.checkedInAt)}</td>
                      <td>{v.checkedOutAt ? when(v.checkedOutAt) : t('visitors.stillIn')}</td>
                      <td>
                        {!v.checkedOutAt && (
                          <Button disabled={busy} onClick={() => out(v)}>
                            {t('visitors.checkOut')}
                            <span className="eds-sr-only"> {v.name}</span>
                          </Button>
                        )}{' '}
                        {v.hasPhoto && (
                          <Button variant="secondary" onClick={() => photoOf(v)}>
                            {t('visitors.viewPhoto')}
                            <span className="eds-sr-only"> {v.name}</span>
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </PageShell>
  );
}
