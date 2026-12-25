import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { PlansView } from './plans-view';

export const metadata: Metadata = { title: t('admin.plans.title') };

export default function PlansPage() {
  return (
    <AdminPage
      title={t('admin.plans.title')}
      needs={['platform.billing.view', 'platform.plans.manage', 'platform.pricing.manage']}
    >
      <PlansView />
    </AdminPage>
  );
}
