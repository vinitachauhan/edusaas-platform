'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, TextField } from '@edusaas/ui';
import { takeHashParams } from '@edusaas/web-client';
import { SsoButtons } from '../../components/sso-buttons';
import { cp } from '../../lib/api';
import { afterSignIn, type SignInResult } from '../../lib/auth';
import { describeError } from '../../lib/errors';

/** Invitation link (#token=…): choose a password or Google/Microsoft, then set up the second step. */
export function AcceptInvite() {
  use(browser('The invitation token arrives in the URL fragment.'));
  const router = useRouter();
  const [token] = useState(() => takeHashParams().get('token'));
  const [info, setInfo] = useState<{ email: string; displayName: string } | null>(null);
  const [invalid, setInvalid] = useState(!token);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!token) return;
    cp<{ email: string; displayName: string }>('/v1/auth/invite/inspect', { body: { token } })
      .then(setInfo)
      .catch(() => setInvalid(true));
  }, [token]);

  if (invalid) return <Alert tone="error">{t('admin.invite.invalid')}</Alert>;
  if (!info) return <p>{t('common.loading')}</p>;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    cp<SignInResult>('/v1/auth/invite/accept', { body: { token, password } })
      .then((r) => router.push(afterSignIn(r, '/tenants')))
      .catch((x: unknown) => setError(describeError(x)))
      .finally(() => setBusy(false));
  };

  return (
    <div>
      <p>{t('admin.invite.intro', { email: info.email })}</p>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit} noValidate>
        <input type="hidden" autoComplete="username" value={info.email} readOnly />
        <TextField
          label={t('admin.invite.password')}
          hint={t('security.password.newHint')}
          type="password"
          autoComplete="new-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <Button type="submit" disabled={busy || password.length < 10}>
          {t('admin.invite.accept')}
        </Button>
      </form>
      <SsoButtons inviteToken={token ?? undefined} onError={(x) => setError(describeError(x))} />
    </div>
  );
}
