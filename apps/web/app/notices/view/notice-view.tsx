'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { audienceLabel, bytes, openFile, when } from '../../../lib/comms';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import type { Notice } from '../notices-view';

/** One notice or class post: marks it read, and lets its author withdraw it. */
export function NoticeView() {
  use(browser('Notices belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, error: tenantError } = useTenant();
  const n = useResource<Notice>(tenant, id ? `/v1/notices/${id}` : null);
  const { notice, error, busy, run } = useAction();
  const [reason, setReason] = useState('');

  useEffect(() => {
    if (tenant && n.data && !n.data.read)
      void regionApi(tenant, `/v1/notices/${n.data.id}/read`, { method: 'POST' }).catch(
        () => undefined,
      );
  }, [tenant, n.data]);
  if (!tenant) return null;
  const d = n.data;

  return (
    <PageShell title={d?.title ?? t('notices.one')}>
      <p>
        <Link
          href={d?.kind === 'post' && d.groupId ? `/notices/feed?group=${d.groupId}` : '/notices'}
        >
          {t('common.back')}
        </Link>
      </p>
      {(tenantError || n.error || error) && (
        <Alert tone="error">{tenantError ?? n.error ?? error}</Alert>
      )}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {d && (
        <article>
          <h1 style={{ fontSize: 26 }}>{d.title ?? t('feed.post')}</h1>
          <p>
            <small>
              {d.place} · {d.author} · {when(d.publishedAt)}
              {d.audience.length > 0 && ` · ${d.audience.map(audienceLabel).join(', ')}`}
            </small>
          </p>
          {d.status !== 'published' && <Alert tone="warning">{t('notices.withdrawn')}</Alert>}
          <div style={{ whiteSpace: 'pre-wrap' }}>{d.body}</div>
          {d.file && (
            <p>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() => void run(() => openFile(tenant, d.file!.id))}
              >
                {t('comms.openFile', { name: d.file.filename, size: bytes(d.file.size) })}
              </Button>
            </p>
          )}
          {d.canManage && d.recipients !== undefined && (
            <p>{t('notices.readBy', { read: d.readCount ?? 0, total: d.recipients })}</p>
          )}
          {d.canManage && d.status === 'published' && (
            <Button
              variant="danger"
              disabled={busy}
              onClick={() =>
                void run(
                  () => regionApi(tenant, `/v1/notices/${d.id}/withdraw`, { method: 'POST' }),
                  t('notices.withdrawnDone'),
                  n.reload,
                )
              }
            >
              {t('notices.withdraw')}
            </Button>
          )}
          {d.canHide && !d.canManage && d.status === 'published' && (
            <Card title={t('feed.hide')} headingLevel={3}>
              <TextField
                label={t('comms.reason')}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                minLength={3}
                maxLength={300}
              />
              <Button
                variant="danger"
                disabled={busy || reason.trim().length < 3}
                onClick={() =>
                  void run(
                    () =>
                      regionApi(tenant, `/v1/notices/${d.id}/hide`, {
                        method: 'POST',
                        body: { reason },
                      }),
                    t('feed.hidden'),
                    n.reload,
                  )
                }
              >
                {t('feed.hide')}
              </Button>
            </Card>
          )}
        </article>
      )}
    </PageShell>
  );
}
