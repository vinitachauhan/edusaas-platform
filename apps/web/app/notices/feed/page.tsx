import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ClassFeedView } from './feed-view';

export const metadata: Metadata = { title: t('feed.title') };

export default function ClassFeedPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ClassFeedView />
    </Suspense>
  );
}
