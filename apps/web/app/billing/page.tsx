import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { BillingView } from './billing-view';

export const metadata: Metadata = { title: t('billing.title') };

export default function BillingPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <BillingView />
    </Suspense>
  );
}
