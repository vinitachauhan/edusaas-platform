import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { NoticesView } from './notices-view';

export const metadata: Metadata = { title: t('notices.title') };

export default function NoticesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <NoticesView />
    </Suspense>
  );
}
