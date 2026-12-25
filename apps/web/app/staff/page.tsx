import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StaffView } from './staff-view';

export const metadata: Metadata = { title: t('staff.title') };

export default function StaffPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StaffView />
    </Suspense>
  );
}
