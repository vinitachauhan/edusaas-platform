'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { when } from '../../../lib/comms';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Reported {
  id: string;
  staff: string;
  guardian: string;
  student: string;
  group: string;
  status: 'open' | 'closed';
  reports: {
    messageId: string;
    from: string;
    body: string;
    reason: string | null;
    at: string;
    hidden: boolean;
  }[];
}

/** Reported conversations for moderators (ADR 0011 §3): hide a message, close or clear. */
export function ModerationView() {
  use(browser('Moderation belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('messages.moderate');
  const list = useResource<{ conversations: Reported[] }>(
    tenant,
    allowed ? '/v1/moderation' : null,
  );
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const reasonFor = (k: string) => reasons[k] ?? '';
  const setReason = (k: string, v: string) => setReasons({ ...reasons, [k]: v });
  const act = (path: string, body: unknown, done: string) =>
    void run(() => regionApi(tenant, path, { method: 'POST', body }), done, list.reload);

  return (
    <PageShell title={t('chat.moderation')}>
      <p>
        <Link href="/messages">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('chat.moderation')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {list.data && !list.data.conversations.length && <p>{t('chat.modNone')}</p>}
      {list.data?.conversations.map((c) => (
        <Card key={c.id} title={`${c.staff} ↔ ${c.guardian}`}>
          <p>
            {t('chat.about', { student: c.student })} · {c.group} ·{' '}
            {c.status === 'closed' ? t('chat.closed') : t('chat.openState')}
          </p>
          <p>
            <Link href={`/messages/thread?id=${c.id}`}>{t('chat.readThread')}</Link>
          </p>
          <ul>
            {c.reports.map((r) => (
              <li key={r.messageId} style={{ marginBottom: 12 }}>
                <q>{r.body}</q> — {t('chat.reportedFor', { reason: r.reason ?? '' })} ({when(r.at)})
                {r.hidden ? (
                  <strong> · {t('chat.hiddenTag')}</strong>
                ) : (
                  <div
                    style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
                  >
                    <TextField
                      label={t('chat.hideWhy')}
                      value={reasonFor(r.messageId)}
                      onChange={(e) => setReason(r.messageId, e.target.value)}
                      minLength={3}
                      maxLength={300}
                    />
                    <Button
                      variant="secondary"
                      disabled={busy || reasonFor(r.messageId).trim().length < 3}
                      onClick={() =>
                        act(
                          `/v1/chat/${r.messageId}/hide`,
                          { reason: reasonFor(r.messageId) },
                          t('chat.hiddenDone'),
                        )
                      }
                    >
                      {t('chat.hide')}
                    </Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
            {c.status === 'open' ? (
              <>
                <TextField
                  label={t('chat.closeWhy')}
                  value={reasonFor(c.id)}
                  onChange={(e) => setReason(c.id, e.target.value)}
                  minLength={3}
                  maxLength={300}
                />
                <Button
                  variant="secondary"
                  disabled={busy || reasonFor(c.id).trim().length < 3}
                  onClick={() =>
                    act(
                      `/v1/conversations/${c.id}/moderate`,
                      { action: 'close', reason: reasonFor(c.id) },
                      t('chat.closedDone'),
                    )
                  }
                >
                  {t('chat.close')}
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  act(
                    `/v1/conversations/${c.id}/moderate`,
                    { action: 'reopen' },
                    t('chat.reopened'),
                  )
                }
              >
                {t('chat.reopen')}
              </Button>
            )}
            <Button
              disabled={busy}
              onClick={() =>
                act(
                  `/v1/conversations/${c.id}/moderate`,
                  { action: 'dismiss' },
                  t('chat.dismissed'),
                )
              }
            >
              {t('chat.dismiss')}
            </Button>
          </div>
        </Card>
      ))}
    </PageShell>
  );
}
