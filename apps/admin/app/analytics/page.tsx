import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { AnalyticsView } from './analytics-view';

export const metadata: Metadata = { title: t('admin.analytics.title') };

export default function AnalyticsPage() {
  return (
    <AdminPage
      title={t('admin.analytics.title')}
      needs={['platform.analytics.view', 'platform.billing.reports']}
    >
      <AnalyticsView />
    </AdminPage>
  );
}
