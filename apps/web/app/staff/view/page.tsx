import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StaffProfile } from './staff-profile';

export const metadata: Metadata = { title: t('staff.profile') };

export default function StaffMemberPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StaffProfile />
    </Suspense>
  );
}
