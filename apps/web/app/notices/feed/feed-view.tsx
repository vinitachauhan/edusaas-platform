'use client';

import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField } from '@edusaas/ui';
import { when } from '../../../lib/comms';
import { groupOptions, useAction, useResource, useStructure } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import type { Notice } from '../notices-view';

interface Feed {
  groupId: string;
  name: string;
  enabled: boolean;
  canToggle: boolean;
  canPost: boolean;
}

/** A class feed (ADR 0011 §2): short posts by the class teacher and Class Reps. */
export function ClassFeedView() {
  use(browser('Class feeds belong to the organisation open in this tab.'));
  const router = useRouter();
  const group = useSearchParams().get('group') ?? '';
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('notices.view');
  const { structure } = useStructure(tenant, allowed);
  const feed = useResource<Feed>(tenant, allowed && group ? `/v1/class-feeds/${group}` : null);
  const posts = useResource<{ notices: Notice[] }>(
    tenant,
    allowed && group ? `/v1/notices?kind=post&groupId=${group}` : null,
  );
  const [body, setBody] = useState('');
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const post = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/notices', {
          method: 'POST',
          body: { kind: 'post', groupId: group, body },
        }),
      t('feed.posted'),
      async () => {
        setBody('');
        await posts.reload();
      },
    );
  };

  return (
    <PageShell title={t('feed.title')}>
      <p>
        <Link href="/notices">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>
        {feed.data ? t('feed.of', { name: feed.data.name }) : t('feed.title')}
      </h1>
      {(tenantError || feed.error || posts.error || error) && (
        <Alert tone="error">{tenantError ?? feed.error ?? posts.error ?? error}</Alert>
      )}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      <SelectField
        label={t('feed.choose')}
        value={group}
        onChange={(e) => router.replace(`/notices/feed?group=${e.target.value}`)}
        options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
      />
      {feed.data && (
        <>
          {!feed.data.enabled && <p>{t('feed.off')}</p>}
          {feed.data.canToggle && (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    regionApi(tenant, `/v1/class-feeds/${group}`, {
                      method: 'PUT',
                      body: { enabled: !feed.data!.enabled },
                    }),
                  feed.data!.enabled ? t('feed.turnedOff') : t('feed.turnedOn'),
                  feed.reload,
                )
              }
            >
              {feed.data.enabled ? t('feed.turnOff') : t('feed.turnOn')}
            </Button>
          )}
          {feed.data.canPost && (
            <Card title={t('feed.new')}>
              <form onSubmit={post}>
                <TextAreaField
                  label={t('feed.message')}
                  hint={t('feed.hint')}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  required
                  maxLength={1000}
                  rows={3}
                />
                <Button type="submit" disabled={busy}>
                  {t('feed.postIt')}
                </Button>
              </form>
            </Card>
          )}
          {posts.data && !posts.data.notices.length && <p>{t('feed.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {posts.data?.notices.map((n) => (
              <li
                key={n.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <div style={{ whiteSpace: 'pre-wrap' }}>{n.body}</div>
                <small>
                  {n.author} · {when(n.publishedAt)} ·{' '}
                  <Link href={`/notices/view?id=${n.id}`}>{t('feed.open')}</Link>
                </small>
              </li>
            ))}
          </ul>
        </>
      )}
    </PageShell>
  );
}
