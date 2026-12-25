import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RateView } from './rate-view';

export const metadata: Metadata = { title: t('help.rate'), robots: { index: false } };

export default function RatePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RateView />
    </Suspense>
  );
}
