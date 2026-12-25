'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, MfaStep, type SecondFactor, TextField } from '@edusaas/ui';
import { passkeysSupported, safePath, takeHashParams } from '@edusaas/web-client';
import { SsoButtons } from '../../components/sso-buttons';
import { cp } from '../../lib/api';
import { afterSignIn, passkeySecondStep, type SignInResult } from '../../lib/auth';
import { describeError } from '../../lib/errors';

const SSO_ERRORS = [
  'sso_failed',
  'sso_expired',
  'sso_no_account',
  'sso_mismatch',
  'sso_invite_required',
];

/** Staff sign-in: password or Google/Microsoft, then the mandatory second step (ADR 0004). */
export function StaffSignIn() {
  use(browser('Sign-in reads the URL fragment and browser passkey support.'));
  const router = useRouter();
  const [returnTo] = useState(() =>
    safePath(new URLSearchParams(window.location.search).get('returnTo'), '/tenants'),
  );
  const [mfa, setMfa] = useState<{ mfaToken: string; methods: SecondFactor[] } | null>(() => {
    const h = takeHashParams();
    const token = h.get('mfa');
    return token
      ? { mfaToken: token, methods: (h.get('methods') ?? 'totp').split(',') as SecondFactor[] }
      : null;
  });
  const [error, setError] = useState<string | null>(() => {
    const code = new URLSearchParams(window.location.search).get('sso_error');
    return code && SSO_ERRORS.includes(code) ? t(`auth.error.${code}` as MessageKey) : null;
  });
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const done = (r: SignInResult) => {
    if (r.status === 'mfa_required') setMfa({ mfaToken: r.mfaToken, methods: r.methods });
    else router.push(afterSignIn(r, returnTo));
  };

  if (mfa) {
    return (
      <MfaStep
        methods={mfa.methods}
        passkeysSupported={passkeysSupported()}
        describeError={describeError}
        onCode={async (code) =>
          done(
            await cp<SignInResult>('/v1/auth/login/mfa', {
              body: { mfaToken: mfa.mfaToken, code },
            }),
          )
        }
        onPasskey={async () => {
          const r = await passkeySecondStep(mfa.mfaToken);
          if (r) done(r);
          return !!r;
        }}
      />
    );
  }

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    cp<SignInResult>('/v1/auth/login/password', { body: { email: email.trim(), password } })
      .then(done)
      .catch((x: unknown) => setError(describeError(x)))
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <p>{t('admin.signIn.intro')}</p>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit} noValidate>
        <TextField
          label={t('admin.email')}
          type="email"
          autoComplete="username"
          required
          autoFocus
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <TextField
          label={t('auth.password.label')}
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button type="submit" disabled={busy || !email.trim() || !password}>
          {t('common.signIn')}
        </Button>
      </form>
      <SsoButtons onError={(x) => setError(describeError(x))} />
    </div>
  );
}
