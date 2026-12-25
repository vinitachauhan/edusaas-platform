'use client';

import Link from 'next/link';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { describeError } from '../../lib/errors';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

export interface PrivacyRequest {
  id: string;
  number: string;
  kind: 'access' | 'correction' | 'erasure' | 'grievance' | 'nomination';
  status: 'received' | 'in_progress' | 'completed' | 'rejected';
  channel: string;
  subjectUserId: string | null;
  subjectName: string;
  subjectContact: string | null;
  description: string;
  response: string | null;
  outcome: unknown;
  dueAt: string;
  overdue: boolean;
  dataJobId: string | null;
  createdAt: string;
  completedAt: string | null;
}

export const KINDS = ['access', 'correction', 'erasure', 'grievance', 'nomination'] as const;
export const kindLabel = (k: string) => t(`privacy.kind.${k}` as MessageKey);
export const statusLabel = (s: string) => t(`privacy.status.${s}` as MessageKey);
const date = (v: string) => new Date(v).toLocaleDateString();

/**
 * "Your data" (DPDP Act 2023, ADR 0006 §10): ask this organisation, as the data fiduciary,
 * for a copy of your data, a correction, erasure, a grievance or a nominee.
 */
export function MyDataView() {
  use(browser('Your data requests go to the organisation open in this tab.'));
  const { tenant, info, impersonating, error: tenantError } = useTenant();
  const [rows, setRows] = useState<PrivacyRequest[] | null>(null);
  const [f, setF] = useState({ kind: 'access', description: '' });
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!tenant) return Promise.resolve();
    return regionApi<PrivacyRequest[]>(tenant, '/v1/privacy/mine')
      .then(setRows)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant]);
  useEffect(() => {
    if (info) void load();
  }, [info, load]);

  if (!tenant) return null;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    regionApi<PrivacyRequest>(tenant, '/v1/privacy/mine', { body: f })
      .then((r) => {
        setF({ kind: 'access', description: '' });
        setError(null);
        setNotice(t('myData.sent', { number: r.number, date: date(r.dueAt) }));
        return load();
      })
      .catch((err: unknown) => setError(describeError(err)));
  };
  const download = (id: string) =>
    regionApi<{ url: string }>(tenant, `/v1/privacy/mine/${id}/download`, { method: 'POST' })
      .then((r) => window.location.assign(r.url))
      .catch((e: unknown) => setError(describeError(e)));

  return (
    <PageShell title={info?.tenant.name ?? tenant.name}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('myData.title')}</h1>
      <p>{t('myData.intro', { name: info?.tenant.name ?? tenant.name })}</p>
      {(error ?? tenantError) && <Alert tone="error">{error ?? tenantError}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {impersonating ? (
        <Alert>{t('myData.notWhileImpersonating')}</Alert>
      ) : (
        <Card title={t('myData.new')}>
          <form onSubmit={submit}>
            <SelectField
              label={t('myData.kind')}
              value={f.kind}
              onChange={(e) => setF({ ...f, kind: e.target.value })}
              options={KINDS.map((k) => ({ value: k, label: kindLabel(k) }))}
              hint={t(`privacy.kind.${f.kind}.hint` as MessageKey)}
            />
            <label style={{ display: 'block', marginBottom: 16, fontWeight: 600 }}>
              {t('myData.description')}
              <textarea
                required
                rows={4}
                maxLength={5000}
                value={f.description}
                onChange={(e) => setF({ ...f, description: e.target.value })}
                style={{ display: 'block', width: '100%' }}
              />
            </label>
            <Button type="submit" disabled={!f.description.trim()}>
              {t('myData.send')}
            </Button>
          </form>
        </Card>
      )}
      <Card title={t('myData.mine')}>
        {!rows ? (
          <p>{t('common.loading')}</p>
        ) : rows.length === 0 ? (
          <p>{t('myData.none')}</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {rows.map((r) => (
              <li
                key={r.id}
                style={{ borderBottom: '1px solid var(--eds-color-border)', padding: '8px 0' }}
              >
                <strong>
                  {r.number} · {kindLabel(r.kind)}
                </strong>{' '}
                · {statusLabel(r.status)} · {t('myData.due', { date: date(r.dueAt) })}
                <div style={{ whiteSpace: 'pre-wrap', color: 'var(--eds-color-text-muted)' }}>
                  {r.description}
                </div>
                {r.response && (
                  <div style={{ marginTop: 4 }}>
                    <strong>{t('myData.response')}</strong>{' '}
                    <span style={{ whiteSpace: 'pre-wrap' }}>{r.response}</span>
                  </div>
                )}
                {r.kind === 'access' &&
                  r.dataJobId &&
                  r.status === 'completed' &&
                  !impersonating && (
                    <Button variant="secondary" onClick={() => void download(r.id)}>
                      {t('myData.download')}
                    </Button>
                  )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </PageShell>
  );
}
