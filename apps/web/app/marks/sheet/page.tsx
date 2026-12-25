import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { SheetView } from './sheet-view';

export const metadata: Metadata = { title: t('marks.sheet') };

export default function MarkSheetPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <SheetView />
    </Suspense>
  );
}
