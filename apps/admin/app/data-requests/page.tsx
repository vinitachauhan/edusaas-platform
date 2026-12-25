import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { DataRequestsView } from './data-requests-view';

export const metadata: Metadata = { title: t('admin.data.title') };

export default function DataRequestsPage() {
  return (
    <AdminPage
      title={t('admin.data.title')}
      needs={['platform.data_requests.manage', 'platform.tenants.delete']}
    >
      <DataRequestsView />
    </AdminPage>
  );
}
