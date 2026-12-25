import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { GuardianProfile } from './guardian-profile';

export const metadata: Metadata = { title: t('guardian.title') };

export default function GuardianPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <GuardianProfile />
    </Suspense>
  );
}
