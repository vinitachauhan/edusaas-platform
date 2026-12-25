import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TemplatesView } from './templates-view';

export const metadata: Metadata = { title: t('cert.templates') };

export default function CertificateTemplatesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TemplatesView />
    </Suspense>
  );
}
