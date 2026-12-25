import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { CertificateView } from './certificate-view';

export const metadata: Metadata = { title: t('cert.title') };

export default function CertificatePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <CertificateView />
    </Suspense>
  );
}
