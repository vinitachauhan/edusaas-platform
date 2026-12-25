import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SubstitutionsView } from './substitutions-view';

export const metadata: Metadata = { title: t('subs.title') };

export default function SubstitutionsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SubstitutionsView />
    </Suspense>
  );
}
