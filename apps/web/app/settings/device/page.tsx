import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { DeviceView } from './device-view';

export const metadata: Metadata = { title: t('device.title') };

export default function DevicePage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <DeviceView />
    </Suspense>
  );
}
