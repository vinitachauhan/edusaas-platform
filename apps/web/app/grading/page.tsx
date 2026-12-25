import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { GradingView } from './grading-view';

export const metadata: Metadata = { title: t('grading.title') };

export default function GradingPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <GradingView />
    </Suspense>
  );
}
