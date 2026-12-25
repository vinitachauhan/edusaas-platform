import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { LegalView } from './legal-view';

export const metadata: Metadata = { title: t('lg.title') };

export default function LegalPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <LegalView />
    </Suspense>
  );
}
