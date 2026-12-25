import {
  apiRequest,
  getPasskey,
  type PublicKeyCredentialRequestOptionsJSON,
} from '@edusaas/web-client';
import type { SecondFactor } from '@edusaas/ui';
import { EDGE_URL } from './config';

export type LoginResult =
  | { status: 'signed_in'; regions: string[] }
  | { status: 'mfa_required'; mfaToken: string; methods: SecondFactor[] };

export interface TenantChoice {
  tenantId: string;
  name: string;
  subdomain: string;
  orgType: string;
  subscriptionState: string;
  roles: string[];
  region: 'in' | 'us';
  apiUrl: string;
}

const edge = <T>(path: string, body?: unknown) => apiRequest<T>(EDGE_URL, path, { body });

export const passwordLogin = (identifier: string, password: string) =>
  edge<LoginResult>('/v1/login/password', { identifier, password });
export const startOtp = (identifier: string) =>
  edge<{ challengeId: string }>('/v1/login/otp/start', { identifier });
export const verifyOtp = (challengeId: string, code: string) =>
  edge<LoginResult>('/v1/login/otp/verify', { challengeId, code });
export const verifyMfaCode = (mfaToken: string, code: string) =>
  edge<LoginResult>('/v1/login/mfa', { mfaToken, code });

/** Passkey second step. Resolves false if the person closed the prompt. */
export async function verifyMfaPasskey(mfaToken: string): Promise<boolean> {
  const options = await edge<PublicKeyCredentialRequestOptionsJSON>(
    '/v1/login/mfa/passkey/options',
    { mfaToken },
  );
  const passkey = await getPasskey(options);
  if (!passkey) return false;
  await edge<LoginResult>('/v1/login/mfa', { mfaToken, passkey });
  return true;
}

export const ssoProviders = () =>
  edge<{ providers: Array<'google' | 'microsoft'> }>('/v1/sso/providers');
export const ssoStartUrl = (provider: string, returnTo?: string) =>
  `${EDGE_URL}/v1/sso/${provider}/start${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}`;

export const listTenants = () =>
  edge<{ tenants: TenantChoice[]; unavailableRegions: string[] }>('/v1/tenants');
export const assertionFor = (region: string) =>
  edge<{ region: string; assertion: string; apiUrl: string }>('/v1/assertions', { region });
export const edgeLogout = () => apiRequest<void>(EDGE_URL, '/v1/logout', { method: 'POST' });

// ── Self-serve signup (Flow 1) ──

export interface SignupOrganisation {
  name: string;
  subdomain: string;
  orgType: 'school' | 'college' | 'coaching' | 'tuition' | 'individual';
  timezone: string;
}

export type SignupResult = LoginResult & {
  tenant: { id: string; subdomain: string; region: 'in' | 'us'; apiUrl: string };
};

export const signupStart = (identifier: string, country: string) =>
  edge<{ signupId: string }>('/v1/signup/start', { identifier, country });
export const signupComplete = (body: {
  signupId: string;
  code: string;
  country: string;
  organisation: SignupOrganisation;
  owner: { displayName: string };
}) => edge<SignupResult>('/v1/signup/complete', body);
