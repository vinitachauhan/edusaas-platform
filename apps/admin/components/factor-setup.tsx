'use client';

import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import {
  ApiError,
  createPasskey,
  passkeysSupported,
  type PublicKeyCredentialCreationOptionsJSON,
} from '@edusaas/web-client';
import { cp } from '../lib/api';
import { describeError } from '../lib/errors';
import { TotpQr } from './totp-qr';

/** Add a passkey or an authenticator app. Used at enrolment and in My account. */
export function FactorSetup({
  hasTotp,
  onDone,
}: {
  hasTotp: boolean;
  onDone: (message: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [totp, setTotp] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');

  const run = (fn: () => Promise<void>) => {
    setError(null);
    fn().catch((e: unknown) => setError(describeError(e)));
  };

  const addPasskey = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      const options = await cp<PublicKeyCredentialCreationOptionsJSON>(
        '/v1/auth/mfa/passkeys/options',
        { method: 'POST' },
      );
      const response = await createPasskey(options);
      if (!response) throw new ApiError(0, 'cancelled', t('mfa.cancelled'));
      await cp('/v1/auth/mfa/passkeys', { body: { name: name.trim(), response } });
      setName('');
      onDone(t('security.passkeys.added'));
    });
  };

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      <Card title={t('security.passkeys.title')}>
        <p>{t('security.passkeys.intro')}</p>
        {passkeysSupported() ? (
          <form onSubmit={addPasskey} noValidate>
            <TextField
              label={t('security.passkeys.name')}
              hint={t('security.passkeys.nameHint')}
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="submit" disabled={!name.trim()}>
              {t('security.passkeys.add')}
            </Button>
          </form>
        ) : (
          <Alert tone="warning">{t('mfa.passkey.unsupported')}</Alert>
        )}
      </Card>
      {!hasTotp && (
        <Card title={t('security.totp.title')}>
          {totp ? (
            <form
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                run(async () => {
                  await cp('/v1/auth/mfa/totp/confirm', { body: { code } });
                  setTotp(null);
                  onDone(t('security.totp.enabled'));
                });
              }}
            >
              <p>{t('security.totp.scan')}</p>
              <TotpQr uri={totp.otpauthUrl} />
              <p>
                {t('security.totp.manual')}{' '}
                <code style={{ wordBreak: 'break-all' }}>{totp.secret}</code>
              </p>
              <TextField
                label={t('mfa.totp.label')}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
              <Button type="submit" disabled={code.length !== 6}>
                {t('security.totp.confirm')}
              </Button>
            </form>
          ) : (
            <Button
              onClick={() =>
                run(async () => setTotp(await cp('/v1/auth/mfa/totp/setup', { method: 'POST' })))
              }
            >
              {t('security.totp.setup')}
            </Button>
          )}
        </Card>
      )}
    </>
  );
}

export function RecoveryCodes({ codes }: { codes: string[] }) {
  return (
    <Card title={t('security.recovery.title')}>
      <Alert tone="warning">{t('security.recovery.show')}</Alert>
      <ol style={{ fontFamily: 'ui-monospace, monospace', fontSize: 18, columns: 2 }}>
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ol>
      <Button
        variant="secondary"
        onClick={() => void navigator.clipboard?.writeText(codes.join('\n'))}
      >
        {t('common.copy')}
      </Button>
    </Card>
  );
}
