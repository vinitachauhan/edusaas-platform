import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MessagesView } from './messages-view';

export const metadata: Metadata = { title: t('chat.title') };

export default function MessagesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MessagesView />
    </Suspense>
  );
}
