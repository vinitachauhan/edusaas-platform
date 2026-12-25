'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, PageShell, TextAreaField } from '@edusaas/ui';
import { lowBandwidth, when } from '../../../lib/comms';
import { describeError } from '../../../lib/errors';
import { useAction } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Message {
  id: string;
  from: 'staff' | 'guardian';
  mine: boolean;
  body: string | null;
  hidden: boolean;
  hiddenReason: string | null;
  afterHours: boolean;
  reported: boolean;
  at: string;
}

interface Thread {
  id: string;
  side: 'staff' | 'guardian' | 'moderator';
  status: 'open' | 'closed';
  closedReason: string | null;
  student: string;
  staff: string;
  guardian: string;
  officeHours: {
    open: boolean;
    nextOpening: string | null;
    mode: 'hold' | 'block';
    timezone: string;
  };
  otherReadAt: string | null;
  messages: Message[];
}

/** One conversation, refreshed every 10 s (30 s in low-bandwidth mode). */
export function ThreadView() {
  use(browser('Conversations belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('messages.send');
  const [thread, setThread] = useState<Thread | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [body, setBody] = useState('');
  const [reporting, setReporting] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const { notice, error, busy, run } = useAction();

  const load = useCallback(() => {
    if (!tenant || !allowed || !id) return Promise.resolve();
    return regionApi<Thread>(tenant, `/v1/conversations/${id}`)
      .then((th) => {
        setThread(th);
        setLoadError(null);
        if (th.side !== 'moderator')
          return regionApi(tenant, `/v1/conversations/${id}/read`, { method: 'POST' });
      })
      .catch((e: unknown) => setLoadError(describeError(e)));
  }, [tenant, allowed, id]);

  useEffect(() => {
    void load();
    const every = lowBandwidth() ? 30_000 : 10_000;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, every);
    return () => clearInterval(timer);
  }, [load]);

  if (!tenant) return null;

  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ afterHours: boolean; notifyAt: string | null }>(
          tenant,
          `/v1/conversations/${id}/messages`,
          { method: 'POST', body: { body } },
        ),
      undefined,
      async (r) => {
        setBody('');
        if (r.afterHours) setReporting(null);
        await load();
      },
    );
  };
  const report = (e: FormEvent) => {
    e.preventDefault();
    if (!reporting) return;
    void run(
      () => regionApi(tenant, `/v1/chat/${reporting}/report`, { method: 'POST', body: { reason } }),
      t('chat.reported'),
      async () => {
        setReporting(null);
        setReason('');
        await load();
      },
    );
  };
  const other = thread ? (thread.side === 'guardian' ? thread.staff : thread.guardian) : '';
  const lastMine = thread?.messages.filter((m) => m.mine).at(-1);
  const seen = !!(lastMine && thread?.otherReadAt && thread.otherReadAt >= lastMine.at);

  return (
    <PageShell title={t('chat.title')}>
      <p>
        <Link href="/messages">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>
        {thread ? t('chat.with', { name: other || t('chat.unknown') }) : t('chat.title')}
      </h1>
      {(tenantError || loadError) && <Alert tone="error">{tenantError ?? loadError}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {thread && (
        <>
          <p>{t('chat.about', { student: thread.student })}</p>
          {thread.status === 'closed' && (
            <Alert tone="warning">
              {t('chat.closedBecause', { reason: thread.closedReason ?? '' })}
            </Alert>
          )}
          {thread.side === 'guardian' && !thread.officeHours.open && (
            <Alert tone="info">
              {thread.officeHours.mode === 'block' ? t('chat.outsideBlock') : t('chat.outsideHold')}{' '}
              {thread.officeHours.nextOpening &&
                t('chat.nextOpening', { at: when(thread.officeHours.nextOpening) })}
            </Alert>
          )}
          <ol aria-label={t('chat.messages')} style={{ listStyle: 'none', padding: 0 }}>
            {thread.messages.map((m) => (
              <li
                key={m.id}
                style={{
                  margin: '8px 0',
                  padding: 12,
                  borderRadius: 8,
                  maxWidth: '85%',
                  marginLeft: m.mine ? 'auto' : 0,
                  background: m.mine
                    ? 'var(--eds-color-surface-alt, #eef3fb)'
                    : 'var(--eds-color-surface, #fff)',
                  border: '1px solid var(--eds-color-border)',
                }}
              >
                <div className="eds-sr-only">
                  {m.mine ? t('chat.you') : m.from === 'staff' ? thread.staff : thread.guardian}
                </div>
                {m.body === null ? (
                  <em>{t('chat.hidden')}</em>
                ) : (
                  <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
                )}
                {m.hidden && m.hiddenReason && (
                  <small> {t('chat.hiddenReason', { reason: m.hiddenReason })}</small>
                )}
                <small style={{ display: 'block' }}>
                  {when(m.at)}
                  {m.afterHours && ` · ${t('chat.afterHours')}`}
                  {m.reported && ` · ${t('chat.reportedTag')}`}
                </small>
                {!m.mine && !m.reported && !m.hidden && thread.side !== 'moderator' && (
                  <Button variant="secondary" onClick={() => setReporting(m.id)}>
                    {t('chat.report')}
                  </Button>
                )}
              </li>
            ))}
          </ol>
          {seen && (
            <p>
              <small>{t('chat.seen')}</small>
            </p>
          )}
          {reporting && (
            <form onSubmit={report}>
              <TextAreaField
                label={t('chat.reportWhy')}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                required
                minLength={3}
                maxLength={300}
                rows={2}
              />
              <Button type="submit" disabled={busy}>
                {t('chat.sendReport')}
              </Button>{' '}
              <Button variant="secondary" onClick={() => setReporting(null)}>
                {t('common.cancel')}
              </Button>
            </form>
          )}
          {thread.side !== 'moderator' && thread.status === 'open' && (
            <form onSubmit={send}>
              <TextAreaField
                label={t('chat.message')}
                value={body}
                onChange={(e) => setBody(e.target.value)}
                required
                maxLength={2000}
                rows={3}
              />
              <Button type="submit" disabled={busy || !body.trim()}>
                {t('chat.send')}
              </Button>
            </form>
          )}
        </>
      )}
    </PageShell>
  );
}
