import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { FeesView } from './fees-view';

export const metadata: Metadata = { title: t('fees.title') };

export default function FeesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <FeesView />
    </Suspense>
  );
}
