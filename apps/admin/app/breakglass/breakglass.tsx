'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

interface Grant {
  id: string;
  tenantId: string;
  tenantName: string | null;
  ticketRef: string;
  reason: string;
  durationMinutes: number;
  status: string;
  active: boolean;
  mine: boolean;
  requestedBy: string;
  decidedBy: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export function BreakGlass() {
  const { can } = useStaff();
  const params = useSearchParams();
  const [rows, setRows] = useState<Grant[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);
  const [f, setF] = useState({
    tenantId: params.get('tenantId') ?? '',
    ticketRef: '',
    reason: '',
    durationMinutes: '60',
  });

  const load = useCallback(
    () =>
      cp<Grant[]>('/v1/breakglass')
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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void act('/v1/breakglass', t('admin.bg.requested'), {
      ...f,
      durationMinutes: Number(f.durationMinutes),
    });
  };
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });

  return (
    <>
      <p>{t('admin.bg.intro')}</p>
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {can('breakglass.request') && (
        <Card title={t('admin.bg.request')}>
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
              label={t('admin.imp.ticket')}
              value={f.ticketRef}
              onChange={set('ticketRef')}
              required
            />
            <TextField
              label={t('admin.bg.duration')}
              type="number"
              min={15}
              max={240}
              value={f.durationMinutes}
              onChange={set('durationMinutes')}
            />
            <TextField
              label={t('admin.imp.reason')}
              value={f.reason}
              onChange={set('reason')}
              required
            />
            <div>
              <Button
                type="submit"
                disabled={!f.tenantId || !f.ticketRef || f.reason.trim().length < 10}
              >
                {t('admin.bg.request')}
              </Button>
            </div>
          </form>
        </Card>
      )}
      <table className="eds-table">
        <thead>
          <tr>
            <th scope="col">{t('admin.imp.col.tenant')}</th>
            <th scope="col">{t('admin.imp.col.ticket')}</th>
            <th scope="col">{t('admin.imp.col.requestedBy')}</th>
            <th scope="col">{t('admin.imp.col.status')}</th>
            <th scope="col">{t('admin.imp.col.actions')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((g) => (
            <tr key={g.id}>
              <td>
                <Link href={`/tenants/view?id=${g.tenantId}`}>{g.tenantName ?? g.tenantId}</Link>
              </td>
              <td>
                {g.ticketRef}
                <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>{g.reason}</div>
              </td>
              <td>
                {g.requestedBy}
                <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                  {when(g.createdAt)}
                </div>
              </td>
              <td>
                {g.active
                  ? t('admin.bg.active', { time: when(g.expiresAt) })
                  : g.status === 'approved'
                    ? 'expired'
                    : g.status}
              </td>
              <td style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {g.status === 'pending' && !g.mine && can('breakglass.approve') && (
                  <>
                    <Button onClick={() => void act(`/v1/breakglass/${g.id}/approve`)}>
                      {t('admin.imp.approve')}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => void act(`/v1/breakglass/${g.id}/reject`)}
                    >
                      {t('admin.imp.reject')}
                    </Button>
                  </>
                )}
                {((g.status === 'pending' && g.mine) ||
                  (g.active && (g.mine || can('breakglass.approve')))) && (
                  <Button
                    variant="danger"
                    onClick={() => void act(`/v1/breakglass/${g.id}/revoke`)}
                  >
                    {g.status === 'pending' ? t('admin.imp.cancel') : t('admin.bg.revoke')}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
