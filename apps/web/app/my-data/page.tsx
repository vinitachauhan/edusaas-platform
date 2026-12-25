import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MyDataView } from './my-data-view';

export const metadata: Metadata = { title: t('myData.title') };

export default function MyDataPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MyDataView />
    </Suspense>
  );
}
