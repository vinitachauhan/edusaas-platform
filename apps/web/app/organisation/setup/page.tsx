import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SetupView } from './setup-view';

export const metadata: Metadata = { title: t('setup.title') };

export default function OrganisationSetupPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SetupView />
    </Suspense>
  );
}
