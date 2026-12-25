import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TodayView } from './today-view';

export const metadata: Metadata = { title: t('attendance.title') };

export default function AttendancePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TodayView />
    </Suspense>
  );
}
