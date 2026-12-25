import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { CouponsView } from './coupons-view';

export const metadata: Metadata = { title: t('admin.coupons.title') };

export default function CouponsPage() {
  return (
    <AdminPage
      title={t('admin.coupons.title')}
      needs={['platform.billing.view', 'platform.plans.manage', 'platform.tenants.discount']}
    >
      <CouponsView />
    </AdminPage>
  );
}
