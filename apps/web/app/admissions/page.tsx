import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AdmissionsView } from './admissions-view';

export const metadata: Metadata = { title: t('adm.title') };

export default function AdmissionsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <AdmissionsView />
    </Suspense>
  );
}
