import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { MarkView } from './mark-view';

export const metadata: Metadata = { title: t('attendance.mark') };

export default function MarkPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <MarkView />
    </Suspense>
  );
}
