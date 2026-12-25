import type { Metadata } from 'next';
import { t } from '@edusaas/i18n';
import { AuthFrame } from '../../components/auth-frame';
import { StaffSignIn } from './staff-sign-in';

export const metadata: Metadata = { title: t('admin.signIn.title') };

export default function SignInPage() {
  return (
    <AuthFrame heading={t('admin.signIn.title')}>
      <StaffSignIn />
    </AuthFrame>
  );
}
