import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TenantHome } from './tenant-home';

export const metadata: Metadata = { title: t('app.name') };

export default function HomePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TenantHome />
    </Suspense>
  );
}
