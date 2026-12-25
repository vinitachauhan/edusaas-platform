import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { LibraryView } from './library-view';

export const metadata: Metadata = { title: t('library.title') };

export default function LibraryPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <LibraryView />
    </Suspense>
  );
}
