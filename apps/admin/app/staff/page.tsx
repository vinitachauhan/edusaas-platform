import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { StaffView } from './staff-view';

export const metadata: Metadata = { title: t('admin.staff.title') };

export default function StaffPage() {
  return (
    <AdminPage
      title={t('admin.staff.title')}
      needs={['platform.staff.view', 'platform.staff.manage']}
    >
      <StaffView />
    </AdminPage>
  );
}
