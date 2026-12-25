import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StudentFeesView } from './student-view';

export const metadata: Metadata = { title: t('fees.studentFees') };

export default function StudentFeesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StudentFeesView />
    </Suspense>
  );
}
