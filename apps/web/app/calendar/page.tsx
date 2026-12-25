import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { CalendarView } from './calendar-view';

export const metadata: Metadata = { title: t('calendar.title') };

export default function CalendarPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <CalendarView />
    </Suspense>
  );
}
