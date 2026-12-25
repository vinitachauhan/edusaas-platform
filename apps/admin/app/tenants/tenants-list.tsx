'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { SelectField } from '../../components/select';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

interface TenantRow {
  id: string;
  name: string | null;
  subdomain: string;
  region: string;
  orgType: string;
  status: string;
  isDemo: boolean;
  createdAt: string;
}

const ORG_TYPES = ['school', 'coaching', 'college', 'tutor', 'training'];

export function TenantsList() {
  const { can } = useStaff();
  const [filters, setFilters] = useState({ q: '', status: '', region: '', orgType: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ tenants: TenantRow[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback((f: typeof filters, p: number) => {
    const qs = new URLSearchParams(Object.entries({ ...f, page: String(p) }).filter(([, v]) => v));
    return cp<{ tenants: TenantRow[]; hasMore: boolean }>(`/v1/tenants?${qs}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e: unknown) => setError(describeError(e)));
  }, []);

  useEffect(() => {
    void load(filters, page);
    // Filters apply on submit; the page number applies at once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page, load]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    setPage(1);
    void load(filters, 1);
  };

  const any = { value: '', label: t('admin.tenants.any') };
  return (
    <>
      {notice && <Alert tone="success">{notice}</Alert>}
      <form
        onSubmit={search}
        role="search"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: 12,
          alignItems: 'end',
        }}
      >
        <TextField
          label={t('admin.tenants.search')}
          value={filters.q}
          onChange={(e) => setFilters({ ...filters, q: e.target.value })}
        />
        <SelectField
          label={t('admin.tenants.status')}
          value={filters.status}
          onChange={(e) => setFilters({ ...filters, status: e.target.value })}
          options={[
            any,
            ...['active', 'suspended', 'provisioning'].map((s) => ({ value: s, label: s })),
          ]}
        />
        <SelectField
          label={t('admin.tenants.region')}
          value={filters.region}
          onChange={(e) => setFilters({ ...filters, region: e.target.value })}
          options={[any, { value: 'in', label: 'India' }, { value: 'us', label: 'United States' }]}
        />
        <SelectField
          label={t('admin.tenants.orgType')}
          value={filters.orgType}
          onChange={(e) => setFilters({ ...filters, orgType: e.target.value })}
          options={[any, ...ORG_TYPES.map((o) => ({ value: o, label: o }))]}
        />
        <div style={{ marginBottom: 16 }}>
          <Button type="submit">{t('admin.tenants.search')}</Button>
        </div>
      </form>
      {error && <Alert tone="error">{error}</Alert>}
      {data && (
        <>
          {data.tenants.length === 0 ? (
            <p>{t('admin.tenants.empty')}</p>
          ) : (
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('admin.tenants.name')}</th>
                  <th scope="col">{t('admin.tenants.subdomain')}</th>
                  <th scope="col">{t('admin.tenants.orgType')}</th>
                  <th scope="col">{t('admin.tenants.region')}</th>
                  <th scope="col">{t('admin.tenants.status')}</th>
                  <th scope="col">{t('admin.tenants.created')}</th>
                </tr>
              </thead>
              <tbody>
                {data.tenants.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <Link href={`/tenants/view?id=${r.id}`}>{r.name ?? r.subdomain}</Link>
                      {r.isDemo && <span> · {t('admin.tenants.demo')}</span>}
                    </td>
                    <td>{r.subdomain}</td>
                    <td>{r.orgType}</td>
                    <td>{r.region.toUpperCase()}</td>
                    <td>{r.status}</td>
                    <td>{when(r.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div style={{ display: 'flex', gap: 12, marginTop: 12 }}>
            {page > 1 && (
              <Button variant="secondary" onClick={() => setPage(page - 1)}>
                {t('admin.tenants.prev')}
              </Button>
            )}
            {data.hasMore && (
              <Button variant="secondary" onClick={() => setPage(page + 1)}>
                {t('admin.tenants.more')}
              </Button>
            )}
          </div>
        </>
      )}
      {can('tenants.create', 'tenants.create_demo') && (
        <CreateTenant
          demoOnly={!can('tenants.create')}
          onCreated={() => {
            setNotice(t('admin.tenants.created.ok'));
            void load(filters, page);
          }}
        />
      )}
    </>
  );
}

function CreateTenant({ demoOnly, onCreated }: { demoOnly: boolean; onCreated: () => void }) {
  const blank = {
    region: 'in',
    name: '',
    subdomain: '',
    orgType: 'school',
    country: 'IN',
    timezone: 'Asia/Kolkata',
    currency: 'INR',
    ownerIdentifier: '',
    ownerName: '',
    isDemo: demoOnly,
  };
  const [f, setF] = useState(blank);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof blank) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    cp('/v1/tenants', {
      body: {
        region: f.region,
        name: f.name,
        subdomain: f.subdomain,
        orgType: f.orgType,
        country: f.country.toUpperCase(),
        timezone: f.timezone,
        currency: f.currency.toUpperCase(),
        owner: { identifier: f.ownerIdentifier, displayName: f.ownerName },
        isDemo: demoOnly || f.isDemo,
      },
    })
      .then(() => {
        setF(blank);
        onCreated();
      })
      .catch((x: unknown) => setError(describeError(x)));
  };
  return (
    <div style={{ marginTop: 32 }}>
      <Card title={demoOnly ? t('admin.tenants.createDemo') : t('admin.tenants.create')}>
        {error && <Alert tone="error">{error}</Alert>}
        <form
          onSubmit={submit}
          noValidate
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            columnGap: 16,
          }}
        >
          <SelectField
            label={t('admin.tenants.region')}
            value={f.region}
            onChange={set('region')}
            options={[
              { value: 'in', label: 'India' },
              { value: 'us', label: 'United States' },
            ]}
          />
          <TextField
            label={t('admin.tenants.name')}
            value={f.name}
            onChange={set('name')}
            required
          />
          <TextField
            label={t('admin.tenants.subdomain')}
            value={f.subdomain}
            onChange={set('subdomain')}
            required
          />
          <SelectField
            label={t('admin.tenants.orgType')}
            value={f.orgType}
            onChange={set('orgType')}
            options={ORG_TYPES.map((o) => ({ value: o, label: o }))}
          />
          <TextField
            label={t('admin.tenants.country')}
            value={f.country}
            onChange={set('country')}
            maxLength={2}
            required
          />
          <TextField
            label={t('admin.tenants.timezone')}
            value={f.timezone}
            onChange={set('timezone')}
            required
          />
          <TextField
            label={t('admin.tenants.currency')}
            value={f.currency}
            onChange={set('currency')}
            maxLength={3}
            required
          />
          <TextField
            label={t('admin.tenants.ownerIdentifier')}
            value={f.ownerIdentifier}
            onChange={set('ownerIdentifier')}
            required
          />
          <TextField
            label={t('admin.tenants.ownerName')}
            value={f.ownerName}
            onChange={set('ownerName')}
            required
          />
          {!demoOnly && (
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
              <input
                type="checkbox"
                checked={f.isDemo}
                onChange={(e) => setF({ ...f, isDemo: e.target.checked })}
              />
              {t('admin.tenants.isDemo')}
            </label>
          )}
          <div>
            <Button type="submit">
              {demoOnly ? t('admin.tenants.createDemo') : t('admin.tenants.create')}
            </Button>
          </div>
        </form>
      </Card>
    </div>
  );
}
