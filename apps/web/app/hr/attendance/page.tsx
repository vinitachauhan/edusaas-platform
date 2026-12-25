import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RegisterView } from './register-view';

export const metadata: Metadata = { title: t('hr.registerTitle') };

export default function StaffAttendancePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RegisterView />
    </Suspense>
  );
}
