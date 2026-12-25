import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { DriveView } from './drive-view';

export const metadata: Metadata = { title: t('tr.driveTitle') };

export default function DrivePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <DriveView />
    </Suspense>
  );
}
