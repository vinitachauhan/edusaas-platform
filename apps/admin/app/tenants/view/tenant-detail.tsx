'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { useStaff, when } from '../../../lib/staff';
import { TenantBilling } from './tenant-billing';

interface Detail {
  id: string;
  name: string;
  subdomain: string;
  region: string;
  status: string;
  orgType: string;
  country: string;
  timezone: string;
  currency: string;
  subscriptionState: string;
  isDemo: boolean;
  createdAt: string;
  counts: Record<string, number>;
}
interface Members {
  expiresAt: string;
  members: Array<{
    membershipId: string;
    displayName: string;
    email: string | null;
    phone: string | null;
    status: string;
    roles: Array<{ name: string }>;
  }>;
}

export function TenantDetail() {
  const id = useSearchParams().get('id') ?? '';
  const { can } = useStaff();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [members, setMembers] = useState<Members | 'locked' | null>(null);

  const load = useCallback(
    () =>
      cp<Detail>(`/v1/tenants/${id}`)
        .then(setD)
        .catch((e: unknown) => setError(describeError(e))),
    [id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const change = (action: 'suspend' | 'reactivate') =>
    cp(`/v1/tenants/${id}/${action}`, { body: { reason } })
      .then(() => {
        setReason('');
        return load();
      })
      .catch((e: unknown) => setError(describeError(e)));

  const viewMembers = () =>
    cp<Members>(`/v1/tenants/${id}/members`)
      .then(setMembers)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.code === 'breakglass_required') setMembers('locked');
        else setError(describeError(e));
      });

  if (error && !d) return <Alert tone="error">{error}</Alert>;
  if (!d) return <p>{t('common.loading')}</p>;
  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      <Card title={d.name}>
        <dl style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '4px 16px' }}>
          <dt>{t('admin.tenants.subdomain')}</dt>
          <dd style={{ margin: 0 }}>{d.subdomain}</dd>
          <dt>{t('admin.tenants.orgType')}</dt>
          <dd style={{ margin: 0 }}>{d.orgType}</dd>
          <dt>{t('admin.tenants.region')}</dt>
          <dd style={{ margin: 0 }}>{d.region.toUpperCase()}</dd>
          <dt>{t('admin.tenants.status')}</dt>
          <dd style={{ margin: 0 }}>
            {d.status} ({d.subscriptionState}){d.isDemo ? ` · ${t('admin.tenants.demo')}` : ''}
          </dd>
          <dt>{t('admin.tenants.country')}</dt>
          <dd style={{ margin: 0 }}>
            {d.country} · {d.timezone} · {d.currency}
          </dd>
          <dt>{t('admin.tenants.created')}</dt>
          <dd style={{ margin: 0 }}>{when(d.createdAt)}</dd>
          <dt>ID</dt>
          <dd style={{ margin: 0 }}>
            <code>{d.id}</code>
          </dd>
        </dl>
      </Card>
      <Card title={t('admin.tenants.counts')}>
        <ul>
          {Object.entries(d.counts).map(([k, v]) => (
            <li key={k}>
              {k}: {v}
            </li>
          ))}
        </ul>
      </Card>
      {can('billing.view', 'tenants.trial', 'tenants.discount') && (
        <TenantBilling tenantId={d.id} />
      )}
      {can('tenants.suspend') && (
        <Card
          title={
            d.status === 'suspended' ? t('admin.tenants.reactivate') : t('admin.tenants.suspend')
          }
        >
          <TextField
            label={t('admin.tenants.reason')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          {d.status === 'suspended' ? (
            <Button disabled={reason.trim().length < 3} onClick={() => void change('reactivate')}>
              {t('admin.tenants.reactivate')}
            </Button>
          ) : (
            <Button
              variant="danger"
              disabled={reason.trim().length < 3}
              onClick={() => void change('suspend')}
            >
              {t('admin.tenants.suspend')}
            </Button>
          )}
        </Card>
      )}
      <Card title={t('admin.tenants.members')}>
        {members === null && (
          <Button variant="secondary" onClick={() => void viewMembers()}>
            {t('admin.tenants.members')}
          </Button>
        )}
        {members === 'locked' && (
          <Alert tone="warning">
            {t('admin.tenants.members.locked')}{' '}
            <Link href={`/breakglass?tenantId=${d.id}`}>{t('admin.bg.request')}</Link>
          </Alert>
        )}
        {members && members !== 'locked' && (
          <>
            <Alert tone="warning">
              {t('admin.tenants.members.grant', { time: when(members.expiresAt) })}
            </Alert>
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('admin.staff.name')}</th>
                  <th scope="col">{t('admin.email')}</th>
                  <th scope="col">{t('admin.staff.roles')}</th>
                  <th scope="col">{t('admin.staff.status')}</th>
                </tr>
              </thead>
              <tbody>
                {members.members.map((m) => (
                  <tr key={m.membershipId}>
                    <td>{m.displayName}</td>
                    <td>{m.email ?? m.phone ?? '—'}</td>
                    <td>{m.roles.map((r) => r.name).join(', ')}</td>
                    <td>{m.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Card>
      {can('impersonation.request') && (
        <p>
          <Link href={`/impersonation?tenantId=${d.id}`}>{t('admin.tenants.impersonate')}</Link>
        </p>
      )}
    </>
  );
}
