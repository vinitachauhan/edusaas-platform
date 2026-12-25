import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TakeView } from './take-view';

export const metadata: Metadata = { title: t('tests.take') };

export default function TakeTestPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TakeView />
    </Suspense>
  );
}
