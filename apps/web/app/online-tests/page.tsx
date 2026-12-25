import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TestsView } from './tests-view';

export const metadata: Metadata = { title: t('tests.title') };

export default function OnlineTestsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TestsView />
    </Suspense>
  );
}
