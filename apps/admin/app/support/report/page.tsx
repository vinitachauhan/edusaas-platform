import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../../components/page';
import { ReportView } from './report-view';

export const metadata: Metadata = { title: t('admin.support.report') };

export default function SupportReportPage() {
  return (
    <AdminPage
      title={t('admin.support.report')}
      needs={['platform.sla.view', 'platform.sla.manage']}
    >
      <ReportView />
    </AdminPage>
  );
}
