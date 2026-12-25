'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { dateText, branchOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { TableRegion } from '../hr/parts';

interface HostelRow {
  id: string;
  branchId: string;
  name: string;
  kind: 'boys' | 'girls' | 'mixed';
  archived: boolean;
  beds: number;
  occupied: number;
}

interface MyResident {
  studentId: string;
  name: string;
  hostel: string;
  room: string;
  bed: string;
  since: string;
  warden: { name: string; phone: string | null } | null;
  rollCalls: {
    date: string;
    session: 'morning' | 'night';
    status: 'present' | 'absent' | 'leave';
  }[];
}

export const rollLabel = (s: string) => t(`ho.rs.${s}` as 'ho.rs.present');
export const sessionLabel = (s: string) => t(`ho.session.${s}` as 'ho.session.night');

/** Hostels (ADR 0014 section 4): the list for wardens; where each child stays for families. */
export function HostelView() {
  use(browser('Hostels belong to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const on = !!info && hasModule('hostel');
  const manage = on && can('hostel.manage');
  const view = on && can('hostel.view');
  const { structure } = useStructure(tenant, manage);
  const list = useResource<{ hostels: HostelRow[] }>(tenant, manage ? '/v1/hostel/hostels' : null);
  const mine = useResource<{ children: MyResident[] }>(tenant, view ? '/v1/hostel/mine' : null);
  const { notice, error, busy, run } = useAction();
  const [form, setForm] = useState({ branchId: '', name: '', kind: 'boys' });
  if (!tenant) return null;
  const branches = branchOptions(structure);

  const add = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/hostel/hostels', {
          method: 'POST',
          body: { branchId: form.branchId || branches[0]?.value, name: form.name, kind: form.kind },
        }),
      t('ho.added'),
      async () => {
        setForm({ ...form, name: '' });
        await list.reload();
      },
    );
  };

  return (
    <PageShell title={t('ho.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ho.title')}</h1>
      {(tenantError || list.error || mine.error) && (
        <Alert tone="error">{tenantError ?? list.error ?? mine.error}</Alert>
      )}
      {info && !view && !manage && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {mine.data?.children.map((c) => (
        <Card key={c.studentId} title={c.name}>
          <p style={{ marginTop: 0 }}>
            {t('ho.stays', { hostel: c.hostel, room: c.room, bed: c.bed })} ·{' '}
            {t('ho.since', { date: dateText(c.since) })}
          </p>
          {c.warden && (
            <p>
              {t('ho.warden')}: {c.warden.name}
              {c.warden.phone && (
                <>
                  {' · '}
                  <a href={`tel:${c.warden.phone}`}>{c.warden.phone}</a>
                </>
              )}
            </p>
          )}
          {c.rollCalls.length > 0 && (
            <TableRegion label={t('ho.recentRoll', { name: c.name })}>
              <thead>
                <tr>
                  <th scope="col">{t('ho.date')}</th>
                  <th scope="col">{t('ho.sessionLabel')}</th>
                  <th scope="col">{t('ho.status')}</th>
                </tr>
              </thead>
              <tbody>
                {c.rollCalls.map((r) => (
                  <tr key={`${r.date}-${r.session}`}>
                    <td>{dateText(r.date)}</td>
                    <td>{sessionLabel(r.session)}</td>
                    <td>{rollLabel(r.status)}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      ))}

      {manage && list.data && (
        <Card title={t('ho.hostels')}>
          {list.data.hostels.length === 0 ? (
            <p>{t('ho.none')}</p>
          ) : (
            <TableRegion label={t('ho.hostels')}>
              <thead>
                <tr>
                  <th scope="col">{t('ho.name')}</th>
                  <th scope="col">{t('ho.kind')}</th>
                  <th scope="col">{t('ho.occupancy')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.hostels.map((h) => (
                  <tr key={h.id}>
                    <td>
                      <Link href={`/hostel/house?id=${h.id}`}>{h.name}</Link>
                      {h.archived && ` (${t('common.archived')})`}
                    </td>
                    <td>{t(`ho.k.${h.kind}` as 'ho.k.boys')}</td>
                    <td>{t('ho.bedsUsed', { occupied: h.occupied, beds: h.beds })}</td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
        </Card>
      )}

      {manage && (
        <Card title={t('ho.new')}>
          <form onSubmit={add}>
            {branches.length > 1 && (
              <SelectField
                label={t('tr.branch')}
                options={branches}
                value={form.branchId || branches[0]?.value}
                onChange={(e) => setForm({ ...form, branchId: e.target.value })}
              />
            )}
            <TextField
              label={t('ho.name')}
              required
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <SelectField
              label={t('ho.kind')}
              options={['boys', 'girls', 'mixed'].map((k) => ({
                value: k,
                label: t(`ho.k.${k}` as 'ho.k.boys'),
              }))}
              value={form.kind}
              onChange={(e) => setForm({ ...form, kind: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('ho.add')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
