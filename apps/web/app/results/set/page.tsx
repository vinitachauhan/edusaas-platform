import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SetView } from './set-view';

export const metadata: Metadata = { title: t('results.set') };

export default function ResultSetPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SetView />
    </Suspense>
  );
}
