import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button } from './button';
import { Alert, TextField } from './form';

export type SecondFactor = 'totp' | 'passkey' | 'recovery';

export interface MfaStepProps {
  methods: SecondFactor[];
  passkeysSupported: boolean;
  /** Runs the passkey ceremony and verifies it. Resolves false when the person closed the prompt. */
  onPasskey: () => Promise<boolean>;
  /** Verifies a TOTP or recovery code. */
  onCode: (code: string) => Promise<void>;
  /** Turns a failure into a sentence for the person. */
  describeError: (e: unknown) => string;
}

/** The second step of sign-in: passkey, authenticator code or recovery code (ADR 0004). */
export function MfaStep({
  methods,
  passkeysSupported,
  onPasskey,
  onCode,
  describeError,
}: MfaStepProps) {
  const canPasskey = methods.includes('passkey') && passkeysSupported;
  const first: SecondFactor = canPasskey
    ? 'passkey'
    : methods.includes('totp')
      ? 'totp'
      : 'recovery';
  const [mode, setMode] = useState<SecondFactor>(first);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(() => onCode(code.trim()));
  };

  const others = (['passkey', 'totp', 'recovery'] as const).filter(
    (m) => m !== mode && methods.includes(m) && (m !== 'passkey' || passkeysSupported),
  );
  const switchLabel = {
    passkey: t('mfa.usePasskey'),
    totp: t('mfa.useTotp'),
    recovery: t('mfa.useRecovery'),
  };

  return (
    <div>
      <h2 style={{ fontSize: 20 }}>{t('mfa.title')}</h2>
      <p>{t('mfa.intro')}</p>
      {error && <Alert tone="error">{error}</Alert>}
      {methods.includes('passkey') && !passkeysSupported && (
        <Alert tone="warning">{t('mfa.passkey.unsupported')}</Alert>
      )}
      {mode === 'passkey' ? (
        <div>
          <p style={{ color: 'var(--eds-color-text-muted)' }}>{t('mfa.passkey.hint')}</p>
          <Button
            disabled={busy}
            onClick={() =>
              void run(async () => {
                if (!(await onPasskey())) setError(t('mfa.cancelled'));
              })
            }
          >
            {t('mfa.passkey.button')}
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} noValidate>
          {mode === 'totp' ? (
            <TextField
              key="totp"
              label={t('mfa.totp.label')}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          ) : (
            <TextField
              key="recovery"
              label={t('mfa.recovery.label')}
              hint={t('mfa.recovery.hint')}
              autoComplete="off"
              spellCheck={false}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          )}
          <Button type="submit" disabled={busy || code.trim().length < 6}>
            {t('mfa.submit')}
          </Button>
        </form>
      )}
      {others.length > 0 && (
        <ul
          style={{
            listStyle: 'none',
            padding: 0,
            marginTop: 'var(--eds-space-6)',
            display: 'grid',
            gap: 'var(--eds-space-2)',
          }}
        >
          {others.map((m) => (
            <li key={m}>
              <Button
                variant="secondary"
                onClick={() => {
                  setMode(m);
                  setCode('');
                  setError(null);
                }}
              >
                {switchLabel[m]}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
