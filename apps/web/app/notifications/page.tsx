import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { NotificationsView } from './notifications-view';

export const metadata: Metadata = { title: t('notes.title') };

export default function NotificationsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <NotificationsView />
    </Suspense>
  );
}
