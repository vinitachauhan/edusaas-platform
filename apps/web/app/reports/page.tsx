import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ReportsView } from './reports-view';

export const metadata: Metadata = { title: t('reports.title') };

export default function ReportsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ReportsView />
    </Suspense>
  );
}
