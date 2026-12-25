import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { BooksView } from './books-view';

export const metadata: Metadata = { title: t('lb.title') };

export default function BooksPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <BooksView />
    </Suspense>
  );
}
