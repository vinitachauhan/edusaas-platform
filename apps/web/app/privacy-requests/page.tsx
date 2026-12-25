import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PrivacyRequestsView } from './privacy-requests-view';

export const metadata: Metadata = { title: t('privacyReq.title') };

export default function PrivacyRequestsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PrivacyRequestsView />
    </Suspense>
  );
}
