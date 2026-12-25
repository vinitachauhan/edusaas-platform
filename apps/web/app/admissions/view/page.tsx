import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { EnquiryView } from './enquiry-view';

export const metadata: Metadata = { title: t('adm.enquiry') };

export default function EnquiryPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <EnquiryView />
    </Suspense>
  );
}
