import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HostelView } from './hostel-view';

export const metadata: Metadata = { title: t('ho.title') };

export default function HostelPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HostelView />
    </Suspense>
  );
}
