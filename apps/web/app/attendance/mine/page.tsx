import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MineView } from './mine-view';

export const metadata: Metadata = { title: t('mine.title') };

export default function MyAttendancePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MineView />
    </Suspense>
  );
}
