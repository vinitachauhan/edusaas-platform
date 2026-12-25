import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MonthView } from './month-view';

export const metadata: Metadata = { title: t('attendance.month') };

export default function MonthPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MonthView />
    </Suspense>
  );
}
