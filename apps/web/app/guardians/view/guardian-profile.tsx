'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { relationshipText } from '../../../lib/people';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface GuardianRecord {
  id: string;
  fullName: string;
  phone: string | null;
  email: string | null;
  occupation: string | null;
  address: string | null;
  hasAccount: boolean;
  children: {
    id: string;
    fullName: string;
    group: string;
    relationship: string;
    isPrimary: boolean;
  }[];
  can: { manage: boolean; invite: boolean };
}

/** A parent or guardian, shared by all their children's records (ADR 0007 §4). */
export function GuardianProfile() {
  use(browser('Parent records belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, error: tenantError } = useTenant();
  const record = useResource<GuardianRecord>(tenant, info && id ? `/v1/guardians/${id}` : null);
  const [editing, setEditing] = useState(false);
  const [f, setF] = useState({ fullName: '', phone: '', email: '', occupation: '', address: '' });
  const { notice, error, busy, run } = useAction();

  if (!tenant) return null;
  const g = record.data;
  const words = info?.tenant.terminology;

  const startEdit = () => {
    if (!g) return;
    setF({
      fullName: g.fullName,
      phone: g.phone ?? '',
      email: g.email ?? '',
      occupation: g.occupation ?? '',
      address: g.address ?? '',
    });
    setEditing(true);
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/guardians/${g!.id}`, {
          method: 'PATCH',
          body: {
            fullName: f.fullName,
            phone: f.phone || null,
            email: f.email || null,
            occupation: f.occupation || null,
            address: f.address || null,
          },
        }),
      t('guardian.saved'),
      () => {
        setEditing(false);
        return record.reload();
      },
    );
  };
  const invite = () =>
    run(
      () => regionApi(tenant, `/v1/guardians/${g!.id}/invite`, { method: 'POST', body: {} }),
      t('student.invited'),
      record.reload,
    );

  return (
    <PageShell title={g?.fullName ?? words?.guardian.singular ?? t('guardian.title')}>
      <p>
        <Link href="/students">{t('student.back', { word: words?.student.plural ?? '' })}</Link>
      </p>
      {(tenantError || record.error) && <Alert tone="error">{tenantError ?? record.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      {id && !g && !record.error && <p>{t('common.loading')}</p>}
      {g && (
        <>
          <h1 style={{ fontSize: 26 }}>{g.fullName}</h1>
          <div role="status" aria-live="polite">
            {notice && <Alert tone="success">{notice}</Alert>}
          </div>
          {error && <Alert tone="error">{error}</Alert>}
          <Card title={t('student.profile')} headingLevel={2}>
            {editing ? (
              <form onSubmit={save}>
                <TextField
                  label={t('students.name')}
                  value={f.fullName}
                  onChange={(e) => setF({ ...f, fullName: e.target.value })}
                  maxLength={200}
                  required
                />
                <TextField
                  label={t('students.phone')}
                  type="tel"
                  value={f.phone}
                  onChange={(e) => setF({ ...f, phone: e.target.value })}
                  maxLength={20}
                  required={!f.email}
                />
                <TextField
                  label={t('students.email')}
                  type="email"
                  value={f.email}
                  onChange={(e) => setF({ ...f, email: e.target.value })}
                  maxLength={254}
                />
                <TextField
                  label={t('guardian.occupation')}
                  value={f.occupation}
                  onChange={(e) => setF({ ...f, occupation: e.target.value })}
                  maxLength={120}
                />
                <TextField
                  label={t('student.address')}
                  value={f.address}
                  onChange={(e) => setF({ ...f, address: e.target.value })}
                  maxLength={500}
                />
                <div style={{ display: 'flex', gap: 12 }}>
                  <Button type="submit" disabled={busy}>
                    {t('common.save')}
                  </Button>
                  <Button variant="secondary" onClick={() => setEditing(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <dl
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'max-content 1fr',
                    gap: '6px 16px',
                  }}
                >
                  <dt>{t('students.phone')}</dt>
                  <dd>{g.phone ?? '—'}</dd>
                  <dt>{t('students.email')}</dt>
                  <dd>{g.email ?? '—'}</dd>
                  <dt>{t('guardian.occupation')}</dt>
                  <dd>{g.occupation ?? '—'}</dd>
                  <dt>{t('student.address')}</dt>
                  <dd>{g.address ?? '—'}</dd>
                  <dt>{t('student.account')}</dt>
                  <dd>{g.hasAccount ? t('student.hasAccount') : t('student.noAccount')}</dd>
                </dl>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {g.can.manage && <Button onClick={startEdit}>{t('common.edit')}</Button>}
                  {g.can.invite && !g.hasAccount && (
                    <Button variant="secondary" onClick={() => void invite()} disabled={busy}>
                      {t('guardian.invite')}
                    </Button>
                  )}
                </div>
              </>
            )}
          </Card>
          <Card
            title={t('guardian.children', { word: words?.student.plural ?? '' })}
            headingLevel={2}
          >
            <ul>
              {g.children.map((c) => (
                <li key={c.id}>
                  <Link href={`/students/view?id=${c.id}`}>{c.fullName}</Link> · {c.group} ·{' '}
                  {relationshipText(c.relationship)}
                  {c.isPrimary && ` · ${t('student.primary')}`}
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </PageShell>
  );
}
