'use client';

import { useSearchParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

interface Row {
  id: string;
  tenantId: string;
  tenantName: string | null;
  user: string;
  ticketRef: string;
  reason: string;
  durationMinutes: number;
  status: string;
  mine: boolean;
  requestedBy: string;
  decidedBy: string | null;
  endsAt: string | null;
  createdAt: string;
}

/** Request → someone else approves → the requester starts a time-boxed session (ADR 0004). */
export function Impersonation() {
  const { can } = useStaff();
  const params = useSearchParams();
  const [rows, setRows] = useState<Row[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [f, setF] = useState({
    tenantId: params.get('tenantId') ?? '',
    identifier: '',
    ticketRef: '',
    reason: '',
    durationMinutes: '30',
  });

  const load = useCallback(
    () =>
      cp<Row[]>('/v1/impersonations')
        .then(setRows)
        .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) })),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const act = (path: string, success?: string, body: object = {}) =>
    cp(path, { body })
      .then(() => {
        if (success) setNotice({ tone: 'success', text: success });
        return load();
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));

  const start = (id: string) =>
    cp<{ url: string; endsAt: string }>(`/v1/impersonations/${id}/start`, { method: 'POST' })
      .then((r) => {
        // A new tab, so the console stays open to end the session.
        window.open(r.url, '_blank', 'noopener');
        setNotice({ tone: 'success', text: t('admin.imp.opened', { time: when(r.endsAt) }) });
        return load();
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act('/v1/impersonations', t('admin.imp.requested'), {
      ...f,
      durationMinutes: Number(f.durationMinutes),
    }).then(() => setF({ ...f, identifier: '', ticketRef: '', reason: '' }));
  };
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });

  return (
    <>
      <p>{t('admin.imp.intro')}</p>
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {can('impersonation.request') && (
        <Card title={t('admin.imp.request')}>
          <form
            onSubmit={submit}
            noValidate
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))',
              columnGap: 16,
            }}
          >
            <TextField
              label={t('admin.imp.tenantId')}
              value={f.tenantId}
              onChange={set('tenantId')}
              required
            />
            <TextField
              label={t('admin.imp.user')}
              value={f.identifier}
              onChange={set('identifier')}
              required
            />
            <TextField
              label={t('admin.imp.ticket')}
              value={f.ticketRef}
              onChange={set('ticketRef')}
              required
            />
            <TextField
              label={t('admin.imp.duration')}
              type="number"
              min={5}
              max={60}
              value={f.durationMinutes}
              onChange={set('durationMinutes')}
            />
            <TextField
              label={t('admin.imp.reason')}
              value={f.reason}
              onChange={set('reason')}
              minLength={10}
              required
            />
            <div>
              <Button
                type="submit"
                disabled={
                  !f.tenantId || !f.identifier || !f.ticketRef || f.reason.trim().length < 10
                }
              >
                {t('admin.imp.request')}
              </Button>
            </div>
          </form>
        </Card>
      )}
      {rows.length === 0 ? (
        <p>{t('admin.imp.empty')}</p>
      ) : (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.imp.col.tenant')}</th>
              <th scope="col">{t('admin.imp.col.user')}</th>
              <th scope="col">{t('admin.imp.col.ticket')}</th>
              <th scope="col">{t('admin.imp.col.requestedBy')}</th>
              <th scope="col">{t('admin.imp.col.status')}</th>
              <th scope="col">{t('admin.imp.col.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.tenantName ?? r.tenantId}</td>
                <td>{r.user}</td>
                <td>
                  {r.ticketRef}
                  <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                    {r.reason}
                  </div>
                </td>
                <td>
                  {r.requestedBy}
                  <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                    {when(r.createdAt)}
                  </div>
                </td>
                <td>
                  {r.status}
                  {r.endsAt && r.status === 'active' && (
                    <div style={{ fontSize: 14 }}>→ {when(r.endsAt)}</div>
                  )}
                </td>
                <td style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {r.status === 'pending' && !r.mine && can('impersonation.approve') && (
                    <>
                      <Button onClick={() => void act(`/v1/impersonations/${r.id}/approve`)}>
                        {t('admin.imp.approve')}
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() => void act(`/v1/impersonations/${r.id}/reject`)}
                      >
                        {t('admin.imp.reject')}
                      </Button>
                    </>
                  )}
                  {r.status === 'approved' && r.mine && (
                    <Button onClick={() => void start(r.id)}>{t('admin.imp.start')}</Button>
                  )}
                  {(r.status === 'pending' || r.status === 'approved') && r.mine && (
                    <Button
                      variant="secondary"
                      onClick={() => void act(`/v1/impersonations/${r.id}/cancel`)}
                    >
                      {t('admin.imp.cancel')}
                    </Button>
                  )}
                  {r.status === 'active' && (r.mine || can('impersonation.approve')) && (
                    <Button
                      variant="danger"
                      onClick={() => void act(`/v1/impersonations/${r.id}/end`)}
                    >
                      {t('admin.imp.end')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
