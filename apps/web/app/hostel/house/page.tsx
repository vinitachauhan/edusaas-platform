import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HouseView } from './house-view';

export const metadata: Metadata = { title: t('ho.houseTitle') };

export default function HousePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HouseView />
    </Suspense>
  );
}
