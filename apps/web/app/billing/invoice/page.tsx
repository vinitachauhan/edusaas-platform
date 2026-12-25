import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { InvoiceView } from './invoice-view';

export const metadata: Metadata = { title: t('invoice.title') };

/** /billing/invoice?id=… (a query, not a path segment: the app is exported as static pages). */
export default function InvoicePage() {
  return (
    <main style={{ padding: 24 }}>
      <Suspense fallback={<p>{t('common.loading')}</p>}>
        <InvoiceView />
      </Suspense>
    </main>
  );
}
