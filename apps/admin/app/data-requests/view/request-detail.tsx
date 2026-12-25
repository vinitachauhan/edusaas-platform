'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card } from '@edusaas/ui';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { useStaff, when } from '../../../lib/staff';
import { kindLabel, statusLabel } from '../data-requests-view';

interface View {
  id: string;
  number: string;
  kind: 'tenant_export' | 'tenant_deletion' | 'dpdp_forward';
  status: string;
  tenantId: string;
  tenantName: string | null;
  subdomain: string | null;
  requesterName: string;
  requestedByStaffId: string | null;
  dueAt: string;
  overdue: boolean;
  details: Record<string, unknown>;
  file: { size: number; sha256: string; expiresAt: string } | null;
  confirmedAt: string | null;
  approvedAt: string | null;
  scheduledFor: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  exportRequest: { id: string; number: string; status: string } | null;
  events: Array<{
    id: string;
    kind: string;
    data: Record<string, unknown>;
    at: string;
    actor_name: string | null;
  }>;
}

const OPEN = ['received', 'awaiting_confirmation', 'awaiting_approval', 'scheduled'];
const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

export function DataRequestDetail() {
  const id = useSearchParams().get('id') ?? '';
  const { me, can } = useStaff();
  const [v, setV] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<View>(`/v1/data-requests/${id}`)
        .then(setV)
        .catch((e: unknown) => setError(describeError(e))),
    [id],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const act = (what: 'approve' | 'cancel', confirm: string, done: string) => {
    if (!window.confirm(confirm)) return;
    cp<View>(`/v1/data-requests/${id}/${what}`, { method: 'POST' })
      .then((x) => {
        setV(x);
        setError(null);
        setNotice(done);
      })
      .catch((e: unknown) => setError(describeError(e)));
  };
  const download = () =>
    cp<{ url: string }>(`/v1/data-requests/${id}/download`, { method: 'POST' })
      .then((r) => {
        window.location.assign(r.url);
        void load();
      })
      .catch((e: unknown) => setError(describeError(e)));

  if (!v) return error ? <Alert tone="error">{error}</Alert> : <p>{t('common.loading')}</p>;
  const isDeletion = v.kind === 'tenant_deletion';
  const ownRequest = v.requestedByStaffId === me.id;

  return (
    <>
      <p>
        <Link href="/data-requests">{t('admin.data.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <Card title={`${v.number} · ${kindLabel(v.kind)}`}>
        <dl
          style={{
            margin: 0,
            display: 'grid',
            gridTemplateColumns: 'max-content 1fr',
            gap: '4px 16px',
          }}
        >
          <dt>{t('admin.support.tenant')}</dt>
          <dd style={{ margin: 0 }}>
            <Link href={`/tenants/view?id=${v.tenantId}`}>{v.tenantName ?? v.tenantId}</Link>
            {v.subdomain && ` (${v.subdomain})`}
          </dd>
          <dt>{t('admin.data.statusLabel')}</dt>
          <dd style={{ margin: 0 }}>
            <strong>{statusLabel(v.status)}</strong>
            {typeof v.details.phase === 'string' && ` · ${v.details.phase}`}
          </dd>
          <dt>{t('admin.data.requestedBy')}</dt>
          <dd style={{ margin: 0 }}>
            {v.requesterName} · {when(v.createdAt)}
          </dd>
          <dt>{t('admin.data.due')}</dt>
          <dd style={{ margin: 0 }}>
            {when(v.dueAt)}
            {v.overdue && <strong> · {t('admin.data.overdue')}</strong>}
          </dd>
          {isDeletion && (
            <>
              <dt>{t('admin.data.confirmedByOwner')}</dt>
              <dd style={{ margin: 0 }}>{v.confirmedAt ? when(v.confirmedAt) : t('common.no')}</dd>
              <dt>{t('admin.data.approved')}</dt>
              <dd style={{ margin: 0 }}>{v.approvedAt ? when(v.approvedAt) : t('common.no')}</dd>
              <dt>{t('admin.data.scheduledFor')}</dt>
              <dd style={{ margin: 0 }}>{when(v.scheduledFor)}</dd>
              <dt>{t('admin.data.finalExport')}</dt>
              <dd style={{ margin: 0 }}>
                {v.exportRequest ? (
                  <Link href={`/data-requests/view?id=${v.exportRequest.id}`}>
                    {v.exportRequest.number} · {statusLabel(v.exportRequest.status)}
                  </Link>
                ) : (
                  '—'
                )}
              </dd>
            </>
          )}
          {v.file && (
            <>
              <dt>{t('admin.data.file')}</dt>
              <dd style={{ margin: 0 }}>
                {mb(v.file.size)} · {t('admin.data.expires', { at: when(v.file.expiresAt) })}
                <br />
                <small>SHA-256 {v.file.sha256}</small>
              </dd>
            </>
          )}
          {v.completedAt && (
            <>
              <dt>{t('admin.data.completed')}</dt>
              <dd style={{ margin: 0 }}>{when(v.completedAt)}</dd>
            </>
          )}
        </dl>
        {v.kind === 'dpdp_forward' && (
          <p>
            {typeof v.details.dpdpKind === 'string' && (
              <strong>{t(`privacy.kind.${v.details.dpdpKind}` as MessageKey)}</strong>
            )}
            {typeof v.details.forwardedAs === 'string' &&
              ` · ${t('admin.data.forwardedAs', { number: v.details.forwardedAs })}`}
            <br />
            {t('admin.data.dpdpNote')}
          </p>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 16, flexWrap: 'wrap' }}>
          {v.kind === 'tenant_export' &&
            v.file &&
            v.status === 'completed' &&
            can('data_requests.manage') && (
              <Button onClick={() => void download()}>{t('admin.data.download')}</Button>
            )}
          {isDeletion && v.status === 'awaiting_approval' && can('tenants.delete') && (
            <Button
              variant="danger"
              disabled={ownRequest}
              title={ownRequest ? t('admin.data.approveOwn') : undefined}
              onClick={() =>
                act(
                  'approve',
                  t('admin.data.approveConfirm', { name: v.tenantName ?? '' }),
                  t('admin.data.approvedNotice'),
                )
              }
            >
              {t('admin.data.approve')}
            </Button>
          )}
          {OPEN.includes(v.status) && (
            <Button
              variant="secondary"
              onClick={() =>
                act('cancel', t('admin.data.cancelConfirm'), t('admin.data.cancelledNotice'))
              }
            >
              {t('admin.data.cancel')}
            </Button>
          )}
        </div>
        {isDeletion && v.status === 'awaiting_approval' && ownRequest && (
          <p style={{ fontSize: 14 }}>{t('admin.data.approveOwn')}</p>
        )}
      </Card>
      <Card title={t('admin.support.history')}>
        <ol style={{ paddingLeft: 20, margin: 0 }}>
          {v.events.map((e) => (
            <li key={e.id}>
              {when(e.at)} · {e.actor_name ?? t('admin.support.system')} · {e.kind}
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}
