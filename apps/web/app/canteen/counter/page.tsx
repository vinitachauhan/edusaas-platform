import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { CounterView } from './counter-view';

export const metadata: Metadata = { title: t('ca.counter') };

export default function Page() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <CounterView />
    </Suspense>
  );
}
