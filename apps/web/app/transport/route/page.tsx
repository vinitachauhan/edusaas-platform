import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RouteView } from './route-view';

export const metadata: Metadata = { title: t('tr.routeTitle') };

export default function RoutePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RouteView />
    </Suspense>
  );
}
