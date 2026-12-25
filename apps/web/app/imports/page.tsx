import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ImportsView } from './imports-view';

export const metadata: Metadata = { title: t('imports.title') };

export default function ImportsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ImportsView />
    </Suspense>
  );
}
