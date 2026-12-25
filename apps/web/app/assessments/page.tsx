import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AssessmentsView } from './assessments-view';

export const metadata: Metadata = { title: t('assessment.title') };

export default function AssessmentsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <AssessmentsView />
    </Suspense>
  );
}
