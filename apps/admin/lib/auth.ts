import type { SecondFactor } from '@edusaas/ui';
import { getPasskey, type PublicKeyCredentialRequestOptionsJSON } from '@edusaas/web-client';
import { cp } from './api';

export type SignInResult =
  | { status: 'signed_in' | 'enrollment_required' }
  | { status: 'mfa_required'; mfaToken: string; methods: SecondFactor[] };

export const afterSignIn = (r: SignInResult, returnTo: string) =>
  r.status === 'enrollment_required' ? '/enroll' : returnTo;

export async function passkeySecondStep(mfaToken: string): Promise<SignInResult | null> {
  const options = await cp<PublicKeyCredentialRequestOptionsJSON>(
    '/v1/auth/login/mfa/passkey/options',
    { body: { mfaToken } },
  );
  const passkey = await getPasskey(options);
  if (!passkey) return null;
  return cp<SignInResult>('/v1/auth/login/mfa', { body: { mfaToken, passkey } });
}

export async function startSso(provider: string, inviteToken?: string) {
  const r = await cp<{ url: string }>(`/v1/auth/sso/${provider}/start`, {
    body: inviteToken ? { inviteToken } : {},
  });
  window.location.assign(r.url);
}
