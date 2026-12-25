'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, PageShell } from '@edusaas/ui';
import { describeError } from '../../../lib/errors';
import { regionApi } from '../../../lib/tenant';
import { publicApi, useTenant } from '../../../lib/use-tenant';

interface Article {
  slug: string;
  title: string;
  summary: string;
  category: string;
  updated_at: string;
  html: string;
}

/**
 * One help article. The HTML comes from the control plane's Markdown renderer, which
 * escapes raw HTML and allows only http(s) and mailto links, so it is safe to insert.
 */
export function ArticleView() {
  use(browser('Help articles depend on the organisation open in this tab.'));
  const slug = useSearchParams().get('slug') ?? '';
  const { tenant, info, error: tenantError } = useTenant({ optional: true });
  const [a, setA] = useState<Article | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [voted, setVoted] = useState(false);
  const signedIn = !!tenant && !!info;
  const ready = !tenant || !!info || !!tenantError;

  useEffect(() => {
    if (!ready || !/^[a-z0-9-]{1,120}$/.test(slug)) return;
    const path = `/kb/articles/${slug}`;
    (signedIn
      ? regionApi<Article>(tenant!, `/v1/support${path}`)
      : publicApi<Article>(`/v1/public${path}`)
    )
      .then(setA)
      .catch((e: unknown) => setError(describeError(e)));
  }, [ready, signedIn, tenant, slug]);

  const vote = (helpful: boolean) => {
    const path = `/kb/articles/${slug}/feedback`;
    (signedIn
      ? regionApi(tenant!, `/v1/support${path}`, { body: { helpful } })
      : publicApi(`/v1/public${path}`, { helpful })
    )
      .then(() => setVoted(true))
      .catch((e: unknown) => setError(describeError(e)));
  };

  return (
    <PageShell title={t('help.title')}>
      <p>
        <Link href="/help">{t('help.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {a && (
        <article>
          <h1 style={{ fontSize: 26 }}>{a.title}</h1>
          {a.summary && (
            <p style={{ fontSize: 18, color: 'var(--eds-color-text-muted)' }}>{a.summary}</p>
          )}
          <div dangerouslySetInnerHTML={{ __html: a.html }} />
          <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
            {t('help.updatedOn', { date: new Date(a.updated_at).toLocaleDateString() })}
          </p>
          <section
            aria-label={t('help.wasHelpful')}
            style={{ borderTop: '1px solid var(--eds-color-border)', paddingTop: 12 }}
          >
            {voted ? (
              <p role="status">{t('help.feedbackThanks')}</p>
            ) : (
              <p style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                {t('help.wasHelpful')}
                <Button variant="secondary" onClick={() => vote(true)}>
                  {t('common.yes')}
                </Button>
                <Button variant="secondary" onClick={() => vote(false)}>
                  {t('common.no')}
                </Button>
              </p>
            )}
            <p>
              {t('help.stillStuck')} <Link href="/help">{t('help.ask')}</Link>
            </p>
          </section>
        </article>
      )}
    </PageShell>
  );
}
