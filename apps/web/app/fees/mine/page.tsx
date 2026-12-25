import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MyFeesView } from './mine-view';

export const metadata: Metadata = { title: t('fees.mine') };

export default function MyFeesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MyFeesView />
    </Suspense>
  );
}
