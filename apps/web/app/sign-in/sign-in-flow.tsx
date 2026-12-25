'use client';

import { useRouter } from 'next/navigation';
import { type FormEvent, use, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, MfaStep, type SecondFactor, TextField } from '@edusaas/ui';
import { passkeysSupported, safePath, takeHashParams } from '@edusaas/web-client';
import { describeError } from '../../lib/errors';
import {
  type LoginResult,
  passwordLogin,
  ssoProviders,
  ssoStartUrl,
  startOtp,
  verifyMfaCode,
  verifyMfaPasskey,
  verifyOtp,
} from '../../lib/edge';

type Step =
  | { kind: 'identify' }
  | { kind: 'password' }
  | { kind: 'otp'; challengeId: string }
  | { kind: 'mfa'; mfaToken: string; methods: SecondFactor[] };

const SSO_ERRORS = ['sso_failed', 'sso_expired', 'sso_no_account', 'sso_mismatch'];

/**
 * Sign-in (ADR 0003/0004): email or mobile, then a password or a one-time code,
 * or Google/Microsoft; then the second step if the account has one.
 */
export function SignInFlow() {
  // Reads the address bar's #fragment (SSO return) and the browser's passkey support.
  use(browser('Sign-in reads the URL fragment and browser passkey support.'));
  const router = useRouter();
  const [returnTo] = useState(() =>
    safePath(new URLSearchParams(window.location.search).get('returnTo'), '/switch'),
  );
  const [step, setStep] = useState<Step>(() => {
    const hash = takeHashParams();
    const mfa = hash.get('mfa');
    if (mfa)
      return {
        kind: 'mfa',
        mfaToken: mfa,
        methods: (hash.get('methods') ?? 'totp').split(',') as SecondFactor[],
      };
    return { kind: 'identify' };
  });
  const [ssoError] = useState(() => {
    const code = new URLSearchParams(window.location.search).get('sso_error');
    return code && SSO_ERRORS.includes(code) ? t(`auth.error.${code}` as MessageKey) : null;
  });
  const [identifier, setIdentifier] = useState('');
  const [secret, setSecret] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(ssoError);
  const [providers, setProviders] = useState<Array<'google' | 'microsoft'>>([]);

  useEffect(() => {
    ssoProviders()
      .then((r) => setProviders(r.providers))
      .catch(() => setProviders([]));
  }, []);

  const after = (r: LoginResult) => {
    if (r.status === 'mfa_required') {
      setStep({ kind: 'mfa', mfaToken: r.mfaToken, methods: r.methods });
      return;
    }
    router.push(returnTo);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  if (step.kind === 'mfa') {
    return (
      <MfaStep
        methods={step.methods}
        passkeysSupported={passkeysSupported()}
        describeError={describeError}
        onCode={async (code) => after(await verifyMfaCode(step.mfaToken, code))}
        onPasskey={async () => {
          const ok = await verifyMfaPasskey(step.mfaToken);
          if (ok) router.push(returnTo);
          return ok;
        }}
      />
    );
  }

  const back = (
    <Button
      variant="secondary"
      onClick={() => {
        setStep({ kind: 'identify' });
        setSecret('');
        setError(null);
      }}
    >
      {t('auth.otp.resend')}
    </Button>
  );

  if (step.kind === 'otp') {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      void run(async () => after(await verifyOtp(step.challengeId, secret.trim())));
    };
    return (
      <form onSubmit={submit} noValidate>
        <Alert>{t('auth.otp.sentTo', { identifier })}</Alert>
        {error && <Alert tone="error">{error}</Alert>}
        <TextField
          label={t('auth.otp.label')}
          inputMode="numeric"
          autoComplete="one-time-code"
          maxLength={6}
          pattern="[0-9]{6}"
          required
          autoFocus
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <div style={{ display: 'flex', gap: 'var(--eds-space-3)', flexWrap: 'wrap' }}>
          <Button type="submit" disabled={busy || secret.trim().length !== 6}>
            {t('auth.otp.submit')}
          </Button>
          {back}
        </div>
      </form>
    );
  }

  if (step.kind === 'password') {
    const submit = (e: FormEvent) => {
      e.preventDefault();
      void run(async () => after(await passwordLogin(identifier.trim(), secret)));
    };
    return (
      <form onSubmit={submit} noValidate>
        <p>
          <strong>{identifier}</strong>
        </p>
        {error && <Alert tone="error">{error}</Alert>}
        <TextField
          label={t('auth.password.label')}
          type="password"
          autoComplete="current-password"
          required
          autoFocus
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <div style={{ display: 'flex', gap: 'var(--eds-space-3)', flexWrap: 'wrap' }}>
          <Button type="submit" disabled={busy || !secret}>
            {t('auth.password.submit')}
          </Button>
          {back}
        </div>
      </form>
    );
  }

  const valid = identifier.trim().length >= 3;
  return (
    <div>
      <p>{t('auth.signIn.intro')}</p>
      {error && <Alert tone="error">{error}</Alert>}
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) setStep({ kind: 'password' });
        }}
      >
        <TextField
          label={t('auth.identifier.label')}
          hint={t('auth.identifier.hint')}
          autoComplete="username"
          required
          autoFocus
          value={identifier}
          onChange={(e) => setIdentifier(e.target.value)}
        />
        <div style={{ display: 'grid', gap: 'var(--eds-space-3)' }}>
          <Button type="submit" disabled={!valid}>
            {t('auth.password.label')}
          </Button>
          <Button
            variant="secondary"
            disabled={!valid || busy}
            onClick={() =>
              void run(async () => {
                const r = await startOtp(identifier.trim());
                setSecret('');
                setStep({ kind: 'otp', challengeId: r.challengeId });
              })
            }
          >
            {t('auth.otp.send')}
          </Button>
        </div>
      </form>
      {providers.length > 0 && (
        <div style={{ marginTop: 'var(--eds-space-6)' }}>
          <p style={{ textAlign: 'center', color: 'var(--eds-color-text-muted)' }}>
            {t('common.or')}
          </p>
          <div style={{ display: 'grid', gap: 'var(--eds-space-3)' }}>
            {providers.map((p) => (
              <a
                key={p}
                href={ssoStartUrl(p, returnTo)}
                style={{
                  display: 'block',
                  textAlign: 'center',
                  padding: 'var(--eds-space-3)',
                  border: '1px solid var(--eds-color-border)',
                  borderRadius: 'var(--eds-radius)',
                  color: 'var(--eds-color-text)',
                  textDecoration: 'none',
                  fontWeight: 600,
                }}
              >
                {t(p === 'google' ? 'auth.sso.google' : 'auth.sso.microsoft')}
              </a>
            ))}
          </div>
          <p style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>{t('auth.sso.hint')}</p>
        </div>
      )}
    </div>
  );
}
