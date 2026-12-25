'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

interface Row {
  id: string;
  number: string;
  kind: 'tenant_export' | 'tenant_deletion' | 'dpdp_forward';
  status: string;
  tenant_id: string;
  tenant_name: string | null;
  requester_name: string;
  due_at: string;
  scheduled_for: string | null;
  created_at: string;
  completed_at: string | null;
  overdue: boolean;
}

export const kindLabel = (k: string) => t(`admin.data.kind.${k}` as MessageKey);
export const statusLabel = (s: string) => t(`admin.data.status.${s}` as MessageKey);
const STATUSES = [
  'received',
  'awaiting_confirmation',
  'awaiting_approval',
  'scheduled',
  'in_progress',
  'completed',
  'rejected',
  'cancelled',
  'failed',
];

/** Tenant exports, deletions and forwarded DPDP requests (ADR 0006 §10). */
export function DataRequestsView() {
  const { can } = useStaff();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [f, setF] = useState({ status: 'open', kind: '', tenantId: '' });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState<'' | 'export' | 'deletion' | 'dpdp'>('');

  const load = useCallback(() => {
    const qs = new URLSearchParams();
    if (f.status) qs.set('status', f.status);
    if (f.kind) qs.set('kind', f.kind);
    if (/^[0-9a-f-]{36}$/i.test(f.tenantId.trim())) qs.set('tenantId', f.tenantId.trim());
    return cp<Row[]>(`/v1/data-requests?${qs}`)
      .then(setRows)
      .catch((e: unknown) => setError(describeError(e)));
  }, [f]);
  useEffect(() => {
    void load();
  }, [load]);

  const created = (msg: string) => {
    setForm('');
    setError(null);
    setNotice(msg);
    void load();
  };

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
        {can('data_requests.manage') && (
          <Button variant="secondary" onClick={() => setForm('export')}>
            {t('admin.data.newExport')}
          </Button>
        )}
        {can('tenants.delete') && (
          <Button variant="secondary" onClick={() => setForm('deletion')}>
            {t('admin.data.newDeletion')}
          </Button>
        )}
        {can('data_requests.manage') && (
          <Button variant="secondary" onClick={() => setForm('dpdp')}>
            {t('admin.data.newDpdp')}
          </Button>
        )}
      </div>
      {form && (
        <NewRequest
          kind={form}
          onCancel={() => setForm('')}
          onDone={created}
          onError={(e) => setError(describeError(e))}
        />
      )}
      <form
        onSubmit={(e) => e.preventDefault()}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
          gap: '0 16px',
        }}
      >
        <SelectField
          label={t('admin.data.statusLabel')}
          value={f.status}
          onChange={(e) => setF({ ...f, status: e.target.value })}
          options={[
            { value: 'open', label: t('admin.data.open') },
            { value: '', label: t('admin.support.all') },
            ...STATUSES.map((s) => ({ value: s, label: statusLabel(s) })),
          ]}
        />
        <SelectField
          label={t('admin.data.kindLabel')}
          value={f.kind}
          onChange={(e) => setF({ ...f, kind: e.target.value })}
          options={[
            { value: '', label: t('admin.support.all') },
            ...['tenant_export', 'tenant_deletion', 'dpdp_forward'].map((k) => ({
              value: k,
              label: kindLabel(k),
            })),
          ]}
        />
        <TextField
          label={t('admin.support.tenantId')}
          value={f.tenantId}
          onChange={(e) => setF({ ...f, tenantId: e.target.value })}
        />
      </form>
      {rows && rows.length === 0 && <p>{t('admin.data.none')}</p>}
      {rows && rows.length > 0 && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.support.number')}</th>
              <th scope="col">{t('admin.data.kindLabel')}</th>
              <th scope="col">{t('admin.support.tenant')}</th>
              <th scope="col">{t('admin.data.statusLabel')}</th>
              <th scope="col">{t('admin.data.requestedBy')}</th>
              <th scope="col">{t('admin.data.due')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <Link href={`/data-requests/view?id=${r.id}`}>{r.number}</Link>
                </td>
                <td>{kindLabel(r.kind)}</td>
                <td>{r.tenant_name ?? r.tenant_id}</td>
                <td>
                  {statusLabel(r.status)}
                  {r.scheduled_for && r.status === 'scheduled' && ` · ${when(r.scheduled_for)}`}
                </td>
                <td>{r.requester_name}</td>
                <td>
                  {when(r.due_at)}
                  {r.overdue && <strong> · {t('admin.data.overdue')}</strong>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function NewRequest({
  kind,
  onCancel,
  onDone,
  onError,
}: {
  kind: 'export' | 'deletion' | 'dpdp';
  onCancel: () => void;
  onDone: (msg: string) => void;
  onError: (e: unknown) => void;
}) {
  const [f, setF] = useState({
    tenantId: '',
    dpdpKind: 'access',
    subjectName: '',
    subjectContact: '',
    description: '',
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const tenantId = f.tenantId.trim();
    if (kind === 'deletion' && !window.confirm(t('admin.data.deletionConfirm'))) return;
    const req =
      kind === 'export'
        ? cp('/v1/data-requests/export', { body: { tenantId } })
        : kind === 'deletion'
          ? cp('/v1/data-requests/deletion', { body: { tenantId } })
          : cp('/v1/data-requests/dpdp', {
              body: {
                tenantId,
                kind: f.dpdpKind,
                subjectName: f.subjectName,
                subjectContact: f.subjectContact.trim() || null,
                description: f.description,
              },
            });
    req.then(() => onDone(t(`admin.data.created.${kind}` as MessageKey))).catch(onError);
  };
  return (
    <Card title={t(`admin.data.new.${kind}` as MessageKey)}>
      <p style={{ marginTop: 0 }}>{t(`admin.data.new.${kind}.hint` as MessageKey)}</p>
      <form onSubmit={submit}>
        <TextField
          label={t('admin.support.tenantId')}
          required
          pattern="[0-9a-fA-F-]{36}"
          value={f.tenantId}
          onChange={(e) => setF({ ...f, tenantId: e.target.value })}
        />
        {kind === 'dpdp' && (
          <>
            <SelectField
              label={t('admin.data.dpdpKind')}
              value={f.dpdpKind}
              onChange={(e) => setF({ ...f, dpdpKind: e.target.value })}
              options={['access', 'correction', 'erasure', 'grievance', 'nomination'].map((k) => ({
                value: k,
                label: t(`privacy.kind.${k}` as MessageKey),
              }))}
            />
            <TextField
              label={t('admin.data.subjectName')}
              required
              maxLength={200}
              value={f.subjectName}
              onChange={(e) => setF({ ...f, subjectName: e.target.value })}
            />
            <TextField
              label={t('admin.data.subjectContact')}
              maxLength={254}
              value={f.subjectContact}
              onChange={(e) => setF({ ...f, subjectContact: e.target.value })}
            />
            <label style={{ display: 'block', marginBottom: 16 }}>
              {t('admin.data.description')}
              <textarea
                required
                rows={4}
                maxLength={10000}
                value={f.description}
                onChange={(e) => setF({ ...f, description: e.target.value })}
                style={{ display: 'block', width: '100%' }}
              />
            </label>
          </>
        )}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button type="submit" variant={kind === 'deletion' ? 'danger' : 'primary'}>
            {t(`admin.data.submit.${kind}` as MessageKey)}
          </Button>
          <Button variant="secondary" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
