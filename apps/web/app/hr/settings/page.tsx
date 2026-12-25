import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { HrSettingsView } from './settings-view';

export const metadata: Metadata = { title: t('hr.settingsTitle') };

export default function HrSettingsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <HrSettingsView />
    </Suspense>
  );
}
