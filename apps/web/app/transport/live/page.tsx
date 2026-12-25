import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { LiveView } from './live-view';

export const metadata: Metadata = { title: t('tr.liveTitle') };

export default function LivePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <LiveView />
    </Suspense>
  );
}
