import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HrView } from './hr-view';

export const metadata: Metadata = { title: t('hr.title') };

export default function HrPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HrView />
    </Suspense>
  );
}
