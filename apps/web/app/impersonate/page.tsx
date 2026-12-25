import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';
import { StartImpersonation } from './start-impersonation';

export const metadata: Metadata = { title: t('imp.starting'), robots: { index: false } };

export default function ImpersonatePage() {
  return (
    <PageShell title={t('app.name')}>
      <Suspense fallback={<p>{t('imp.starting')}</p>}>
        <StartImpersonation />
      </Suspense>
    </PageShell>
  );
}
