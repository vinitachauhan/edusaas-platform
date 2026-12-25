import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PurposesView } from './purposes-view';

export const metadata: Metadata = { title: t('consent.purposes') };

export default function ConsentPurposesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PurposesView />
    </Suspense>
  );
}
