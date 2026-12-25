import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { WatchView } from './watch-view';

export const metadata: Metadata = { title: t('live.watch') };

export default function LiveWatchPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <WatchView />
    </Suspense>
  );
}
