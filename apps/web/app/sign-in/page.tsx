import type { Metadata } from 'next';
import { Suspense } from 'react';
import { t } from '@edusaas/i18n';
import { AuthFrame } from '../../components/auth-frame';
import { SignInFlow } from './sign-in-flow';

export const metadata: Metadata = { title: t('auth.signIn.title') };

export default function SignInPage() {
  return (
    <AuthFrame>
      <h1 style={{ fontSize: 26 }}>{t('auth.signIn.title')}</h1>
      <Suspense fallback={<p>{t('common.loading')}</p>}>
        <SignInFlow />
      </Suspense>
    </AuthFrame>
  );
}
