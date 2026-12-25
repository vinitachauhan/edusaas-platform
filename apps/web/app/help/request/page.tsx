import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RequestView } from './request-view';

export const metadata: Metadata = { title: t('help.request') };

export default function HelpRequestPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RequestView />
    </Suspense>
  );
}
