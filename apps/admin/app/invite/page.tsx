import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AuthFrame } from '../../components/auth-frame';
import { AcceptInvite } from './accept-invite';

export const metadata: Metadata = { title: t('admin.invite.title') };

export default function InvitePage() {
  return (
    <AuthFrame heading={t('admin.invite.title')}>
      <AcceptInvite />
    </AuthFrame>
  );
}
