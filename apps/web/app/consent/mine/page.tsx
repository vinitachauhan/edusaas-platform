import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MyConsentsView } from './my-consents-view';

export const metadata: Metadata = { title: t('consent.mine') };

export default function MyConsentsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MyConsentsView />
    </Suspense>
  );
}
