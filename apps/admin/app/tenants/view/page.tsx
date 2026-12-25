import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../../components/page';
import { TenantDetail } from './tenant-detail';

export const metadata: Metadata = { title: t('admin.tenants.detail') };

export default function TenantDetailPage() {
  return (
    <AdminPage title={t('admin.tenants.detail')} needs={['platform.tenants.view']}>
      <TenantDetail />
    </AdminPage>
  );
}
