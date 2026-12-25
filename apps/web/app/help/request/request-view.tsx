'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { type Attachment, AttachmentPicker, categoryLabel, requestStatus } from '../help-view';

interface Detail {
  id: string;
  number: string;
  subject: string;
  status: string;
  category: string;
  requesterName: string;
  createdAt: string;
  mine: boolean;
  canRate: boolean;
  csatScore: number | null;
  messages: Array<{
    id: string;
    from: 'you' | 'support';
    authorName: string;
    body: string;
    attachments: Array<{ name: string; size: number; key: string }>;
    createdAt: string;
  }>;
}

/** One help request: the conversation without staff notes, a reply box and the rating. */
export function RequestView() {
  use(browser('Help requests belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, impersonating } = useTenant();
  const [d, setD] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!tenant) return Promise.resolve();
    return regionApi<Detail>(tenant, `/v1/support/tickets/${id}`)
      .then(setD)
      .catch((e: unknown) => setError(describeError(e)));
  }, [tenant, id]);
  useEffect(() => {
    void load();
  }, [load]);

  const open = (key: string) => {
    if (!tenant) return;
    regionApi<{ url: string }>(
      tenant,
      `/v1/support/tickets/${id}/attachment?key=${encodeURIComponent(key)}`,
    )
      .then((r) => window.open(r.url, '_blank', 'noopener'))
      .catch((e: unknown) => setError(describeError(e)));
  };

  if (!tenant) return null;
  return (
    <PageShell title={t('help.title')}>
      <p>
        <Link href="/help">{t('help.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {!d ? (
        !error && <p>{t('common.loading')}</p>
      ) : (
        <>
          <h1 style={{ fontSize: 24 }}>
            {d.number} · {d.subject}
          </h1>
          <p>
            {requestStatus(d.status)} · {categoryLabel(d.category)} ·{' '}
            {t('help.openedBy', {
              name: d.requesterName,
              date: new Date(d.createdAt).toLocaleDateString(),
            })}
          </p>
          {d.status === 'awaiting_you' && <Alert tone="warning">{t('help.awaitingYou')}</Alert>}
          <section aria-label={t('help.conversation')}>
            {d.messages.map((m) => (
              <article
                key={m.id}
                style={{
                  border: '1px solid var(--eds-color-border)',
                  borderLeft: `4px solid ${m.from === 'support' ? 'var(--eds-color-primary)' : 'var(--eds-color-border)'}`,
                  borderRadius: 8,
                  padding: 12,
                  marginBottom: 12,
                }}
              >
                <header style={{ fontSize: 14, marginBottom: 8 }}>
                  <strong>{m.authorName}</strong> · {new Date(m.createdAt).toLocaleString()}
                </header>
                <div style={{ whiteSpace: 'pre-wrap' }}>{m.body}</div>
                {m.attachments.length > 0 && (
                  <ul style={{ marginBottom: 0 }}>
                    {m.attachments.map((a) => (
                      <li key={a.key}>
                        <button
                          type="button"
                          onClick={() => open(a.key)}
                          style={{
                            background: 'none',
                            border: 'none',
                            padding: 0,
                            color: 'var(--eds-color-primary)',
                            textDecoration: 'underline',
                            cursor: 'pointer',
                          }}
                        >
                          {a.name}
                        </button>{' '}
                        ({Math.ceil(a.size / 1024)} KB)
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            ))}
          </section>
          {d.status !== 'closed' && (
            <Reply
              tenant={tenant}
              id={d.id}
              resolved={d.status === 'resolved'}
              onSent={() => {
                setNotice(t('help.replySent'));
                void load();
              }}
              onError={setError}
            />
          )}
          {d.status === 'closed' && <p>{t('help.closedNote')}</p>}
          {d.canRate && !impersonating && (
            <Rate
              onRate={(score, comment) =>
                regionApi(tenant, `/v1/support/tickets/${d.id}/rate`, { body: { score, comment } })
                  .then(() => {
                    setNotice(t('help.thanks'));
                    return load();
                  })
                  .catch((e: unknown) => setError(describeError(e)))
              }
            />
          )}
          {d.csatScore != null && <p>{t('help.rated', { score: d.csatScore })}</p>}
        </>
      )}
    </PageShell>
  );
}

function Reply({
  tenant,
  id,
  resolved,
  onSent,
  onError,
}: {
  tenant: CurrentTenant;
  id: string;
  resolved: boolean;
  onSent: () => void;
  onError: (e: string) => void;
}) {
  const [body, setBody] = useState('');
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    regionApi(tenant, `/v1/support/tickets/${id}/messages`, { body: { body, attachments } })
      .then(() => {
        setBody('');
        setAttachments([]);
        onSent();
      })
      .catch((err: unknown) => onError(describeError(err)))
      .finally(() => setBusy(false));
  };
  return (
    <Card title={resolved ? t('help.reopen') : t('help.reply')}>
      {resolved && <p style={{ marginTop: 0 }}>{t('help.reopen.hint')}</p>}
      <form onSubmit={submit}>
        <label style={{ display: 'block', marginBottom: 16, fontWeight: 600 }}>
          {t('help.yourMessage')}
          <textarea
            required
            rows={5}
            maxLength={20000}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        <AttachmentPicker
          tenant={tenant}
          value={attachments}
          onChange={setAttachments}
          onError={onError}
        />
        <Button type="submit" disabled={busy || !body.trim()}>
          {t('help.sendReply')}
        </Button>
      </form>
    </Card>
  );
}

/** Five-point rating with an optional comment (keyboard-operable radio group). */
export function Rate({
  onRate,
}: {
  onRate: (score: number, comment: string | null) => Promise<unknown>;
}) {
  const [score, setScore] = useState(0);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Card title={t('help.rate')}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          void onRate(score, comment.trim() || null).finally(() => setBusy(false));
        }}
      >
        <fieldset style={{ border: 'none', padding: 0, margin: '0 0 16px' }}>
          <legend style={{ marginBottom: 8 }}>{t('help.rate.question')}</legend>
          {[1, 2, 3, 4, 5].map((n) => (
            <label key={n} style={{ marginRight: 16 }}>
              <input
                type="radio"
                name="score"
                value={n}
                checked={score === n}
                onChange={() => setScore(n)}
              />{' '}
              {t(`help.rate.${n}` as 'help.rate.1')}
            </label>
          ))}
        </fieldset>
        <label style={{ display: 'block', marginBottom: 16 }}>
          {t('help.rate.comment')}
          <textarea
            rows={3}
            maxLength={2000}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        <Button type="submit" disabled={busy || !score}>
          {t('help.rate.send')}
        </Button>
      </form>
    </Card>
  );
}
