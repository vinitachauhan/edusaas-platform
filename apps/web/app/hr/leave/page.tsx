import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { LeaveView } from './leave-view';

export const metadata: Metadata = { title: t('hr.leaveTitle') };

export default function LeaveApprovalsPage() {
  return (
    <Suspense fallback={<p style={{ padding: 24 }}>{t('common.loading')}</p>}>
      <LeaveView />
    </Suspense>
  );
}
