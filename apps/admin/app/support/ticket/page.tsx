import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AdminPage } from '../../../components/page';
import { TicketView } from './ticket-view';

export const metadata: Metadata = { title: t('admin.support.ticket') };

export default function TicketPage() {
  return (
    <AdminPage title={t('admin.support.ticket')} needs={['platform.tickets.work']}>
      <TicketView />
    </AdminPage>
  );
}
