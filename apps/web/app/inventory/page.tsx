import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { InventoryView } from './inventory-view';

export const metadata: Metadata = { title: t('inv.title') };

export default function InventoryPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <InventoryView />
    </Suspense>
  );
}
