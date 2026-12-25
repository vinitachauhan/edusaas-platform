import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { PricingView } from './pricing-view';

export const metadata: Metadata = { title: t('admin.pricing.title') };

export default function PricingPage() {
  return (
    <AdminPage
      title={t('admin.pricing.title')}
      needs={['platform.billing.view', 'platform.pricing.manage']}
    >
      <PricingView />
    </AdminPage>
  );
}
