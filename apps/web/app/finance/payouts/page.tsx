import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PayoutsView } from './payouts-view';

export const metadata: Metadata = { title: t('finance.payouts') };

export default function PayoutsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PayoutsView />
    </Suspense>
  );
}
