import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { FeeSettingsView } from './settings-view';

export const metadata: Metadata = { title: t('fees.settings') };

export default function FeeSettingsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <FeeSettingsView />
    </Suspense>
  );
}
