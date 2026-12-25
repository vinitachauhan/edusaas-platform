import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SettingsView } from './settings-view';

export const metadata: Metadata = { title: t('attendance.settings') };

export default function AttendanceSettingsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SettingsView />
    </Suspense>
  );
}
