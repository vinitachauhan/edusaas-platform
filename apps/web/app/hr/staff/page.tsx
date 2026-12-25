import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StaffHrView } from './staff-view';

export const metadata: Metadata = { title: t('hr.staffTitle') };

export default function StaffHrPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StaffHrView />
    </Suspense>
  );
}
