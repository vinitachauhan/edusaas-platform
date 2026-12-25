import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ConcessionsView } from './concessions-view';

export const metadata: Metadata = { title: t('fees.concessions') };

export default function ConcessionsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ConcessionsView />
    </Suspense>
  );
}
