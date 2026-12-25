import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StudentProfile } from './student-profile';

export const metadata: Metadata = { title: t('student.title') };

export default function StudentPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StudentProfile />
    </Suspense>
  );
}
