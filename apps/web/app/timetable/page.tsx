import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { TimetableView } from './timetable-view';

export const metadata: Metadata = { title: t('timetable.title') };

export default function TimetablePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <TimetableView />
    </Suspense>
  );
}
