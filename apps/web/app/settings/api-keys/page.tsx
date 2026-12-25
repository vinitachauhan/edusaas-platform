import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ApiKeysView } from './api-keys-view';

export const metadata: Metadata = { title: t('ak.title') };

export default function ApiKeysPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ApiKeysView />
    </Suspense>
  );
}
