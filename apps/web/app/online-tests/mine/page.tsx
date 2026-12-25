import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MyTestsView } from './mine-view';

export const metadata: Metadata = { title: t('tests.mine') };

export default function MyTestsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MyTestsView />
    </Suspense>
  );
}
