import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ArticleView } from './article-view';

export const metadata: Metadata = { title: t('help.article') };

export default function HelpArticlePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ArticleView />
    </Suspense>
  );
}
