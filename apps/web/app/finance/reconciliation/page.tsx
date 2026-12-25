import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ReconciliationView } from './reconciliation-view';

export const metadata: Metadata = { title: t('finance.reconciliation') };

export default function ReconciliationPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ReconciliationView />
    </Suspense>
  );
}
