import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SheetsView } from './sheets-view';

export const metadata: Metadata = { title: t('marks.title') };

export default function MarksPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SheetsView />
    </Suspense>
  );
}
