import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TransportView } from './transport-view';

export const metadata: Metadata = { title: t('tr.title') };

export default function TransportPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TransportView />
    </Suspense>
  );
}
