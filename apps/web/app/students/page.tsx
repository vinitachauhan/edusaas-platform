import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StudentsView } from './students-view';

export const metadata: Metadata = { title: t('students.title') };

export default function StudentsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StudentsView />
    </Suspense>
  );
}
