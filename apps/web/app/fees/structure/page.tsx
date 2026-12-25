import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { StructureView } from './structure-view';

export const metadata: Metadata = { title: t('fees.structure') };

export default function StructurePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <StructureView />
    </Suspense>
  );
}
