import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../components/page';
import { BreakGlass } from './breakglass';

export const metadata: Metadata = { title: t('admin.bg.title') };

export default function BreakGlassPage() {
  return (
    <AdminPage
      title={t('admin.bg.title')}
      needs={['platform.breakglass.request', 'platform.breakglass.approve']}
    >
      <BreakGlass />
    </AdminPage>
  );
}
