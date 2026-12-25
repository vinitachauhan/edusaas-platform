import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { VisitorsView } from './visitors-view';

export const metadata: Metadata = { title: t('visitors.title') };

export default function VisitorsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <VisitorsView />
    </Suspense>
  );
}
