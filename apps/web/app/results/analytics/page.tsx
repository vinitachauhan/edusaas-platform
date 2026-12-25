import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AnalyticsView } from './analytics-view';

export const metadata: Metadata = { title: t('analytics.title') };

export default function AnalyticsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <AnalyticsView />
    </Suspense>
  );
}
