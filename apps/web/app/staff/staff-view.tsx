'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { branchOptions, type Structure, useAction, useResource, useStructure } from '../../lib/org';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Row {
  id: string;
  fullName: string;
  employeeNo: string | null;
  designation: string | null;
  department: string | null;
  status: string;
  email: string | null;
  phone: string | null;
  hasAccount?: boolean;
}

/** Staff records (ADR 0007 §4). A record does not need an app account. */
export function StaffView() {
  use(browser('Staff records belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('staff.view');
  const { structure } = useStructure(tenant, !!info && can('org.structure.view'));
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('active');
  const params = new URLSearchParams({ status });
  if (search) params.set('q', search);
  const list = useResource<Row[]>(tenant, allowed ? `/v1/staff?${params.toString()}` : null);
  const [adding, setAdding] = useState(false);

  if (!tenant) return null;
  const words = info?.tenant.terminology;
  const plural = words?.staff.plural ?? t('staff.title');
  const find = (e: FormEvent) => {
    e.preventDefault();
    setSearch(q.trim());
  };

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
            {can('staff.manage') && structure && (
              <Button onClick={() => setAdding((a) => !a)} aria-expanded={adding}>
                {t('staff.add', { word: words?.staff.singular ?? '' })}
              </Button>
            )}
            {can('org.import') && <Link href="/imports">{t('home.imports')}</Link>}
          </nav>
          {adding && structure && (
            <AddStaff
              tenant={tenant}
              structure={structure}
              onCreated={(id) => router.push(`/staff/view?id=${id}`)}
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
              label={t('staff.search')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              maxLength={100}
            />
            <SelectField
              label={t('students.status')}
              value={status}
              options={(['active', 'left', 'all'] as const).map((s) => ({
                value: s,
                label: t(`staff.status.${s}`),
              }))}
              onChange={(e) => setStatus(e.target.value)}
            />
            <div style={{ marginBottom: 16 }}>
              <Button type="submit">{t('students.find')}</Button>
            </div>
          </form>
          <p role="status" aria-live="polite">
            {list.data && t('staff.count', { n: list.data.length })}
          </p>
          {list.data && list.data.length > 0 && (
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('students.name')}</th>
                  <th scope="col">{t('staff.employeeNo')}</th>
                  <th scope="col">{t('staff.designation')}</th>
                  <th scope="col">{t('staff.department')}</th>
                  <th scope="col">{t('staff.contact')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/staff/view?id=${s.id}`}>{s.fullName}</Link>
                      {s.status !== 'active' && ` (${t('staff.status.left')})`}
                    </td>
                    <td>{s.employeeNo ?? '—'}</td>
                    <td>{s.designation ?? '—'}</td>
                    <td>{s.department ?? '—'}</td>
                    <td>{[s.phone, s.email].filter(Boolean).join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </PageShell>
  );
}

function AddStaff({
  tenant,
  structure,
  onCreated,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  onCreated: (id: string) => void;
}) {
  const branches = branchOptions(structure);
  const [f, setF] = useState({
    fullName: '',
    branchId: branches[0]?.value ?? '',
    employeeNo: '',
    designation: '',
    departmentId: '',
    email: '',
    phone: '',
  });
  const { error, busy, run } = useAction();
  const departments = structure.departments.filter((d) => d.branchId === f.branchId);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/staff', {
          method: 'POST',
          body: {
            fullName: f.fullName,
            branchId: f.branchId,
            employeeNo: f.employeeNo || null,
            designation: f.designation || null,
            departmentId: f.departmentId || null,
            email: f.email || null,
            phone: f.phone || null,
          },
        }),
      undefined,
      (r) => onCreated(r.id),
    );
  };
  return (
    <Card title={t('staff.addTitle')}>
      <form onSubmit={submit}>
        {error && <Alert tone="error">{error}</Alert>}
        <TextField
          label={t('students.name')}
          value={f.fullName}
          onChange={set('fullName')}
          maxLength={200}
          required
          autoComplete="off"
        />
        {!structure.terminology.lite && branches.length > 1 && (
          <SelectField
            label={t('setup.groups.branch')}
            value={f.branchId}
            options={branches}
            onChange={set('branchId')}
          />
        )}
        <TextField
          label={t('staff.employeeNo')}
          hint={t('common.optional')}
          value={f.employeeNo}
          onChange={set('employeeNo')}
          maxLength={40}
        />
        <TextField
          label={t('staff.designation')}
          hint={t('common.optional')}
          value={f.designation}
          onChange={set('designation')}
          maxLength={120}
        />
        {departments.length > 0 && (
          <SelectField
            label={t('staff.department')}
            value={f.departmentId}
            options={[
              { value: '', label: t('common.none') },
              ...departments.map((d) => ({ value: d.id, label: d.name })),
            ]}
            onChange={set('departmentId')}
          />
        )}
        <TextField
          label={t('students.email')}
          type="email"
          value={f.email}
          onChange={set('email')}
          maxLength={254}
        />
        <TextField
          label={t('students.phone')}
          type="tel"
          value={f.phone}
          onChange={set('phone')}
          maxLength={20}
        />
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}
