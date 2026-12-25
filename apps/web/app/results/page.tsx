import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SetsView } from './sets-view';

export const metadata: Metadata = { title: t('results.title') };

export default function ResultsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SetsView />
    </Suspense>
  );
}
