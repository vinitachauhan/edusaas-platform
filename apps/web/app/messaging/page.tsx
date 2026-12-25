import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MessagingView } from './messaging-view';

export const metadata: Metadata = { title: t('messaging.title') };

export default function MessagingPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MessagingView />
    </Suspense>
  );
}
