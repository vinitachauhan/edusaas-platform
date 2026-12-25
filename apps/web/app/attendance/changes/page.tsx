import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { ChangesView } from './changes-view';

export const metadata: Metadata = { title: t('attendance.changes') };

export default function ChangesPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <ChangesView />
    </Suspense>
  );
}
