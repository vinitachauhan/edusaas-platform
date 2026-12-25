import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ThreadView } from './thread-view';

export const metadata: Metadata = { title: t('chat.thread') };

export default function ThreadPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ThreadView />
    </Suspense>
  );
}
