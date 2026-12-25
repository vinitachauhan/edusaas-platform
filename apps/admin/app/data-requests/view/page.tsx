import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../../components/page';
import { DataRequestDetail } from './request-detail';

export const metadata: Metadata = { title: t('admin.data.detail') };

export default function DataRequestPage() {
  return (
    <AdminPage
      title={t('admin.data.detail')}
      needs={['platform.data_requests.manage', 'platform.tenants.delete']}
    >
      <DataRequestDetail />
    </AdminPage>
  );
}
