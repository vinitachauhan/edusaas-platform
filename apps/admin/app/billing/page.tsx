import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { BillingOps } from './billing-ops';

export const metadata: Metadata = { title: t('admin.billing.title') };

export default function BillingPage() {
  return (
    <AdminPage
      title={t('admin.billing.title')}
      needs={['platform.billing.view', 'platform.billing.reports']}
    >
      <BillingOps />
    </AdminPage>
  );
}
