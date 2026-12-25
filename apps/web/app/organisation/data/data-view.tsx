'use client';

import Link from 'next/link';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface DataRequest {
  id: string;
  number: string;
  kind: 'tenant_export' | 'tenant_deletion';
  status: string;
  file: { size: number; sha256: string; expiresAt: string } | null;
  confirmedAt: string | null;
  scheduledFor: string | null;
  createdAt: string;
  completedAt: string | null;
}

const OPEN = ['received', 'awaiting_confirmation', 'awaiting_approval', 'scheduled', 'in_progress'];
const when = (v: string | null) => (v ? new Date(v).toLocaleString() : '—');
const size = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;

/**
 * The organisation's data (ADR 0006 §10): a full export as a ZIP of CSV and JSON files,
 * and closing the organisation, which only the owner can ask for and confirm.
 */
export function DataView() {
  use(browser('Data exports belong to the organisation open in this tab.'));
  const { tenant, info, can, impersonating, error: tenantError } = useTenant();
  const [rows, setRows] = useState<DataRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(() => {
    if (!tenant) return Promise.resolve();
    return regionApi<DataRequest[]>(tenant, '/v1/org/data/requests')
      .then(setRows)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant]);
  useEffect(() => {
    if (info && can('data.export')) void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, load]);
  // Refresh while an export or deletion is running.
  useEffect(() => {
    if (!rows?.some((r) => r.status === 'in_progress')) return;
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [rows, load]);

  const run = (p: Promise<unknown>, done: string) =>
    p
      .then(() => {
        setError(null);
        setNotice(done);
        return load();
      })
      .catch((e: unknown) => {
        setNotice(null);
        setError(describeError(e));
      });

  if (!tenant) return null;
  const exportBusy = rows?.some((r) => r.kind === 'tenant_export' && OPEN.includes(r.status));
  const deletion = rows?.find((r) => r.kind === 'tenant_deletion' && OPEN.includes(r.status));

  const download = (id: string) =>
    regionApi<{ url: string }>(tenant, `/v1/org/data/requests/${id}/download`, { method: 'POST' })
      .then((r) => window.location.assign(r.url))
      .catch((e: unknown) => setError(describeError(e)));

  const askDeletion = (e: FormEvent) => {
    e.preventDefault();
    void run(
      regionApi(tenant, '/v1/org/data/deletion', { body: { confirmSubdomain: confirm.trim() } }),
      t('orgData.deletion.requested'),
    ).then(() => {
      setConfirm('');
      setDeleting(false);
    });
  };
  const confirmDeletion = (id: string) => (e: FormEvent) => {
    e.preventDefault();
    void run(
      regionApi(tenant, `/v1/org/data/requests/${id}/confirm`, {
        body: { subdomain: confirm.trim() },
      }),
      t('orgData.deletion.confirmed'),
    ).then(() => setConfirm(''));
  };

  return (
    <PageShell title={info?.tenant.name ?? tenant.name}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('orgData.title')}</h1>
      {(error ?? tenantError) && <Alert tone="error">{error ?? tenantError}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {info && !can('data.export') && <Alert>{t('orgData.noAccess')}</Alert>}
      {info && can('data.export') && (
        <>
          <Card title={t('orgData.export')}>
            <p style={{ marginTop: 0 }}>{t('orgData.export.hint')}</p>
            <Button
              disabled={exportBusy}
              onClick={() =>
                void run(
                  regionApi(tenant, '/v1/org/data/export', { method: 'POST' }),
                  t('orgData.export.started'),
                )
              }
            >
              {exportBusy ? t('orgData.export.running') : t('orgData.export.start')}
            </Button>
          </Card>

          <Card title={t('orgData.history')}>
            {!rows ? (
              <p>{t('common.loading')}</p>
            ) : rows.length === 0 ? (
              <p>{t('orgData.none')}</p>
            ) : (
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('orgData.number')}</th>
                    <th scope="col">{t('orgData.kind')}</th>
                    <th scope="col">{t('orgData.status')}</th>
                    <th scope="col">{t('orgData.requested')}</th>
                    <th scope="col">{t('orgData.file')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td>{r.number}</td>
                      <td>{t(`orgData.kind.${r.kind}` as MessageKey)}</td>
                      <td>
                        {t(`admin.data.status.${r.status}` as MessageKey)}
                        {r.scheduledFor && r.status === 'scheduled' && ` · ${when(r.scheduledFor)}`}
                      </td>
                      <td>{when(r.createdAt)}</td>
                      <td>
                        {r.kind === 'tenant_export' && r.status === 'completed' && r.file ? (
                          new Date(r.file.expiresAt) > new Date() ? (
                            <>
                              <Button variant="secondary" onClick={() => void download(r.id)}>
                                {t('orgData.download', { size: size(r.file.size) })}
                              </Button>
                              <br />
                              <small>{t('orgData.until', { at: when(r.file.expiresAt) })}</small>
                            </>
                          ) : (
                            t('orgData.expired')
                          )
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          <Card title={t('orgData.deletion')}>
            {deletion ? (
              <>
                <p style={{ marginTop: 0 }}>
                  {t('orgData.deletion.pending', {
                    number: deletion.number,
                    status: t(`admin.data.status.${deletion.status}` as MessageKey),
                  })}
                  {deletion.scheduledFor &&
                    ` ${t('orgData.deletion.runs', { at: when(deletion.scheduledFor) })}`}
                </p>
                {deletion.status === 'awaiting_confirmation' &&
                  !deletion.confirmedAt &&
                  !impersonating && (
                    <form onSubmit={confirmDeletion(deletion.id)}>
                      <TextField
                        label={t('orgData.deletion.typeSubdomain')}
                        hint={t('orgData.deletion.typeSubdomain.hint')}
                        required
                        autoComplete="off"
                        value={confirm}
                        onChange={(e) => setConfirm(e.target.value)}
                      />
                      <Button type="submit" variant="danger">
                        {t('orgData.deletion.confirm')}
                      </Button>
                    </form>
                  )}
                {!impersonating && deletion.status !== 'in_progress' && (
                  <p>
                    <Button
                      variant="secondary"
                      onClick={() => {
                        if (window.confirm(t('orgData.deletion.cancelConfirm')))
                          void run(
                            regionApi(tenant, `/v1/org/data/requests/${deletion.id}/cancel`, {
                              method: 'POST',
                            }),
                            t('orgData.deletion.cancelled'),
                          );
                      }}
                    >
                      {t('orgData.deletion.cancel')}
                    </Button>
                  </p>
                )}
              </>
            ) : impersonating ? (
              <p>{t('orgData.deletion.notWhileImpersonating')}</p>
            ) : deleting ? (
              <form onSubmit={askDeletion}>
                <Alert tone="warning">{t('orgData.deletion.warning')}</Alert>
                <TextField
                  label={t('orgData.deletion.typeSubdomain')}
                  hint={t('orgData.deletion.typeSubdomain.hint')}
                  required
                  autoComplete="off"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
                <div style={{ display: 'flex', gap: 8 }}>
                  <Button type="submit" variant="danger" disabled={!confirm.trim()}>
                    {t('orgData.deletion.request')}
                  </Button>
                  <Button variant="secondary" onClick={() => setDeleting(false)}>
                    {t('common.cancel')}
                  </Button>
                </div>
              </form>
            ) : (
              <>
                <p style={{ marginTop: 0 }}>{t('orgData.deletion.hint')}</p>
                <Button variant="danger" onClick={() => setDeleting(true)}>
                  {t('orgData.deletion.start')}
                </Button>
              </>
            )}
          </Card>
        </>
      )}
    </PageShell>
  );
}
