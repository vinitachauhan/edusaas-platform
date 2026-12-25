import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { DomainView } from './domain-view';

export const metadata: Metadata = { title: t('cd.title') };

export default function DomainPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <DomainView />
    </Suspense>
  );
}
