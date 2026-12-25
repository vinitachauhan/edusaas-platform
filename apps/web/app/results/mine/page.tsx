import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MyResultsView } from './mine-view';

export const metadata: Metadata = { title: t('results.mine') };

export default function MyResultsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MyResultsView />
    </Suspense>
  );
}
