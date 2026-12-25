import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { PtmView } from './ptm-view';

export const metadata: Metadata = { title: t('ptm.title') };

export default function PtmPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <PtmView />
    </Suspense>
  );
}
