import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { FeeReportsView } from './reports-view';

export const metadata: Metadata = { title: t('fees.reports') };

export default function FeeReportsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <FeeReportsView />
    </Suspense>
  );
}
