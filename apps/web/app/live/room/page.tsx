import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { RoomView } from './room-view';

export const metadata: Metadata = { title: t('live.room') };

export default function LiveRoomPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <RoomView />
    </Suspense>
  );
}
