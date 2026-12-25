'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { genderOptions, relationshipOptions } from '../../lib/people';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Row {
  id: string;
  fullName: string;
  admissionNo: string | null;
  rollNo: string | null;
  group: string;
  status: string;
  hasAccount: boolean;
}

const PAGE = 50;

/** Students in the caller's reach, in the organisation's words (ADR 0007 §4). */
export function StudentsView() {
  use(browser('Student records belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('students.view');
  const { structure } = useStructure(tenant, !!info && can('org.structure.view'));
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [groupId, setGroupId] = useState('');
  const [status, setStatus] = useState('active');
  const [offset, setOffset] = useState(0);
  const params = new URLSearchParams({ status, limit: String(PAGE), offset: String(offset) });
  if (search) params.set('q', search);
  if (groupId) params.set('groupId', groupId);
  const list = useResource<{ total: number; students: Row[] }>(
    tenant,
    allowed ? `/v1/students?${params.toString()}` : null,
  );
  const [adding, setAdding] = useState(false);

  if (!tenant) return null;
  const words = info?.tenant.terminology;
  const plural = words?.student.plural ?? t('students.title');
  const groups = groupOptions(structure);

  const find = (e: FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setSearch(q.trim());
  };
  const total = list.data?.total ?? 0;

  return (
    <PageShell title={plural}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{plural}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {allowed && (
        <>
          <nav
            style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 16 }}
            aria-label={plural}
          >
            {can('students.manage') && groups.length > 0 && (
              <Button onClick={() => setAdding((a) => !a)} aria-expanded={adding}>
                {t('students.add', { word: words?.student.singular ?? '' })}
              </Button>
            )}
            {can('students.manage') && (
              <Link href="/students/promote">{t('students.promote')}</Link>
            )}
            {can('org.import') && <Link href="/imports">{t('home.imports')}</Link>}
          </nav>
          {adding && (
            <AddStudent
              tenant={tenant}
              groups={groups}
              withGuardian={can('guardians.manage')}
              onCreated={(id) => router.push(`/students/view?id=${id}`)}
            />
          )}
          <form
            onSubmit={find}
            role="search"
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              alignItems: 'end',
            }}
          >
            <TextField
              label={t('students.search')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              maxLength={100}
            />
            {groups.length > 0 && (
              <SelectField
                label={t('students.group')}
                value={groupId}
                options={[{ value: '', label: t('students.allGroups') }, ...groups]}
                onChange={(e) => {
                  setGroupId(e.target.value);
                  setOffset(0);
                }}
              />
            )}
            <SelectField
              label={t('students.status')}
              value={status}
              options={(['active', 'left', 'graduated', 'transferred', 'all'] as const).map(
                (s) => ({
                  value: s,
                  label: t(`students.status.${s}`),
                }),
              )}
              onChange={(e) => {
                setStatus(e.target.value);
                setOffset(0);
              }}
            />
            <div style={{ marginBottom: 16 }}>
              <Button type="submit">{t('students.find')}</Button>
            </div>
          </form>
          <p role="status" aria-live="polite">
            {list.data && t('students.found', { n: total })}
          </p>
          {list.data && list.data.students.length > 0 && (
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('students.name')}</th>
                  <th scope="col">{t('students.admissionNo')}</th>
                  <th scope="col">{t('students.group')}</th>
                  <th scope="col">{t('students.rollNo')}</th>
                  {status !== 'active' && <th scope="col">{t('students.status')}</th>}
                </tr>
              </thead>
              <tbody>
                {list.data.students.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/students/view?id=${s.id}`}>{s.fullName}</Link>
                    </td>
                    <td>{s.admissionNo ?? '—'}</td>
                    <td>{s.group}</td>
                    <td>{s.rollNo ?? '—'}</td>
                    {status !== 'active' && <td>{t(`students.status.${s.status as 'active'}`)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {total > PAGE && (
            <nav
              aria-label={t('common.pages')}
              style={{ display: 'flex', gap: 12, alignItems: 'center', marginTop: 12 }}
            >
              <Button
                variant="secondary"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE))}
              >
                {t('common.previous')}
              </Button>
              <span>
                {t('common.range', { from: offset + 1, to: Math.min(total, offset + PAGE), total })}
              </span>
              <Button
                variant="secondary"
                disabled={offset + PAGE >= total}
                onClick={() => setOffset(offset + PAGE)}
              >
                {t('common.next')}
              </Button>
            </nav>
          )}
        </>
      )}
    </PageShell>
  );
}

function AddStudent({
  tenant,
  groups,
  withGuardian,
  onCreated,
}: {
  tenant: CurrentTenant;
  groups: { value: string; label: string }[];
  withGuardian: boolean;
  onCreated: (id: string) => void;
}) {
  const [f, setF] = useState({
    fullName: '',
    groupId: groups[0]?.value ?? '',
    admissionNo: '',
    dateOfBirth: '',
    gender: '',
  });
  const [g, setG] = useState({ fullName: '', phone: '', email: '', relationship: 'mother' });
  const { error, busy, run } = useAction();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/students', {
          method: 'POST',
          body: {
            fullName: f.fullName,
            groupId: f.groupId,
            admissionNo: f.admissionNo || null,
            dateOfBirth: f.dateOfBirth || null,
            gender: f.gender || null,
            guardians:
              withGuardian && g.fullName
                ? [
                    {
                      fullName: g.fullName,
                      phone: g.phone || null,
                      email: g.email || null,
                      relationship: g.relationship,
                    },
                  ]
                : [],
          },
        }),
      undefined,
      (r) => onCreated(r.id),
    );
  };
  return (
    <Card title={t('students.addTitle')}>
      <form onSubmit={submit}>
        {error && <Alert tone="error">{error}</Alert>}
        <TextField
          label={t('students.name')}
          value={f.fullName}
          onChange={(e) => setF({ ...f, fullName: e.target.value })}
          maxLength={200}
          required
          autoComplete="off"
        />
        <SelectField
          label={t('students.group')}
          value={f.groupId}
          options={groups}
          onChange={(e) => setF({ ...f, groupId: e.target.value })}
        />
        <TextField
          label={t('students.admissionNo')}
          hint={t('students.admissionNoHint')}
          value={f.admissionNo}
          onChange={(e) => setF({ ...f, admissionNo: e.target.value })}
          maxLength={40}
        />
        <TextField
          label={t('students.dob')}
          type="date"
          value={f.dateOfBirth}
          onChange={(e) => setF({ ...f, dateOfBirth: e.target.value })}
        />
        <SelectField
          label={t('students.gender')}
          value={f.gender}
          options={genderOptions()}
          onChange={(e) => setF({ ...f, gender: e.target.value })}
        />
        {withGuardian && (
          <fieldset style={{ border: 'none', padding: 0 }}>
            <legend style={{ fontWeight: 700, marginBottom: 8 }}>{t('students.guardian')}</legend>
            <TextField
              label={t('students.guardianName')}
              hint={t('common.optional')}
              value={g.fullName}
              onChange={(e) => setG({ ...g, fullName: e.target.value })}
              maxLength={200}
            />
            <SelectField
              label={t('students.relationship')}
              value={g.relationship}
              options={relationshipOptions()}
              onChange={(e) => setG({ ...g, relationship: e.target.value })}
            />
            <TextField
              label={t('students.phone')}
              type="tel"
              value={g.phone}
              onChange={(e) => setG({ ...g, phone: e.target.value })}
              maxLength={20}
              required={!!g.fullName && !g.email}
            />
            <TextField
              label={t('students.email')}
              type="email"
              value={g.email}
              onChange={(e) => setG({ ...g, email: e.target.value })}
              maxLength={254}
            />
          </fieldset>
        )}
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}
