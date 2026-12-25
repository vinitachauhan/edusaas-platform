import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';
import { SecuritySettings } from './security-settings';

export const metadata: Metadata = { title: t('security.title') };

export default function SecurityPage() {
  return (
    <PageShell title={t('app.name')}>
      <h1 style={{ fontSize: 26 }}>{t('security.title')}</h1>
      <Suspense fallback={<p>{t('common.loading')}</p>}>
        <SecuritySettings />
      </Suspense>
    </PageShell>
  );
}
