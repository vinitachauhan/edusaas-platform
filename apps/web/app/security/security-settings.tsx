'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, type ReactNode, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import {
  apiRequest,
  ApiError,
  createPasskey,
  passkeysSupported,
  type PublicKeyCredentialCreationOptionsJSON,
  type RequestOptions,
} from '@edusaas/web-client';
import { TotpQr } from '../../components/totp-qr';
import { describeError } from '../../lib/errors';
import { currentTenant } from '../../lib/tenant';

interface Me {
  displayName: string;
  email: string | null;
  phone: string | null;
  isHomeRegion: boolean;
  hasPassword: boolean;
  mfa: {
    enrolled: boolean;
    totp: boolean;
    methods: string[];
    passkeys: number;
    recoveryCodesLeft: number;
    satisfiedThisSession: boolean;
  };
}
interface Passkey {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}
interface SessionRow {
  id: string;
  device: string | null;
  lastSeenAt: string;
  current: boolean;
}

const date = (v: string) => new Date(v).toLocaleString();

/** The person's own account: password, authenticator app, passkeys, recovery codes, devices. */
export function SecuritySettings() {
  use(browser('Settings use the region chosen in this tab.'));
  const router = useRouter();
  const [tenant] = useState(currentTenant);
  const [me, setMe] = useState<Me | null>(null);
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const call = useCallback(
    <T,>(path: string, opts?: RequestOptions) => apiRequest<T>(tenant!.apiUrl, path, opts),
    [tenant],
  );

  /** Fetches everything, then applies it in one callback. */
  const load = useCallback(
    () =>
      Promise.all([call<Me>('/v1/me'), call<SessionRow[]>('/v1/me/sessions')])
        .then(async ([m, s]) => ({
          m,
          s,
          p: m.isHomeRegion ? await call<Passkey[]>('/v1/me/mfa/passkeys') : [],
        }))
        .then(({ m, s, p }) => {
          setMe(m);
          setSessions(s);
          setPasskeys(p);
        })
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 401) router.replace('/switch');
          else setNotice({ tone: 'error', text: describeError(e) });
        }),
    [call, router],
  );

  useEffect(() => {
    if (!tenant) router.replace('/switch');
    else void load();
  }, [tenant, load, router]);

  const act = async (fn: () => Promise<void>, success?: string) => {
    setNotice(null);
    try {
      await fn();
      if (success) setNotice({ tone: 'success', text: success });
      await load();
    } catch (e) {
      setNotice({ tone: 'error', text: describeError(e) });
    }
  };

  if (!tenant) return null;
  if (!me) return notice ? <Alert tone="error">{notice.text}</Alert> : <p>{t('common.loading')}</p>;

  return (
    <div style={{ maxWidth: 720 }}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {!me.isHomeRegion ? (
        <Alert tone="warning">{t('security.homeOnly')}</Alert>
      ) : (
        <>
          <PasswordCard
            me={me}
            onSave={(body) =>
              act(() => call('/v1/me/password', { body }), t('security.password.changed'))
            }
          />
          <TotpCard me={me} call={call} act={act} />
          <PasskeysCard
            passkeys={passkeys}
            mfaOk={me.mfa.satisfiedThisSession}
            call={call}
            act={act}
          />
          <RecoveryCard
            me={me}
            call={call}
            onError={(text) => setNotice({ tone: 'error', text })}
            reload={load}
          />
        </>
      )}
      <Card title={t('security.sessions.title')}>
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {sessions.map((s) => (
            <li
              key={s.id}
              style={{ padding: '8px 0', borderBottom: '1px solid var(--eds-color-border)' }}
            >
              <div>{s.device ?? '—'}</div>
              <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                {s.current
                  ? t('security.sessions.current')
                  : t('security.sessions.lastSeen', { date: date(s.lastSeenAt) })}
              </div>
              {!s.current && (
                <Button
                  variant="secondary"
                  onClick={() =>
                    void act(() => call(`/v1/me/sessions/${s.id}`, { method: 'DELETE' }))
                  }
                >
                  {t('security.sessions.revoke')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}

type Call = <T>(path: string, opts?: RequestOptions) => Promise<T>;
type Act = (fn: () => Promise<void>, success?: string) => Promise<void>;

function PasswordCard({
  me,
  onSave,
}: {
  me: Me;
  onSave: (b: { currentPassword?: string; newPassword: string }) => Promise<void>;
}) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave(
      me.hasPassword ? { currentPassword: current, newPassword: next } : { newPassword: next },
    ).then(() => {
      setCurrent('');
      setNext('');
    });
  };
  return (
    <Card title={t('security.password.title')}>
      {!me.hasPassword && <p>{t('security.password.none')}</p>}
      <form onSubmit={submit} noValidate>
        {me.hasPassword && (
          <TextField
            label={t('security.password.current')}
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
          />
        )}
        <TextField
          label={t('security.password.new')}
          hint={t('security.password.newHint')}
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={(e) => setNext(e.target.value)}
        />
        <Button type="submit" disabled={next.length < 10}>
          {me.hasPassword ? t('security.password.change') : t('security.password.set')}
        </Button>
      </form>
    </Card>
  );
}

function TotpCard({ me, call, act }: { me: Me; call: Call; act: Act }) {
  const [setup, setSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState('');
  return (
    <Card title={t('security.totp.title')}>
      {me.mfa.totp ? (
        <p>{t('security.totp.on')}</p>
      ) : setup ? (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              await call('/v1/me/mfa/totp/confirm', { body: { code } });
              setSetup(null);
              setCode('');
            }, t('security.totp.enabled'));
          }}
        >
          <p>{t('security.totp.scan')}</p>
          <TotpQr uri={setup.otpauthUrl} />
          <p>
            {t('security.totp.manual')}{' '}
            <code style={{ wordBreak: 'break-all' }}>{setup.secret}</code>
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
        <>
          <p>{t('security.totp.off')}</p>
          <Button
            onClick={() =>
              void act(async () =>
                setSetup(await call('/v1/me/mfa/totp/setup', { method: 'POST' })),
              )
            }
          >
            {t('security.totp.setup')}
          </Button>
        </>
      )}
    </Card>
  );
}

function PasskeysCard({
  passkeys,
  mfaOk,
  call,
  act,
}: {
  passkeys: Passkey[];
  mfaOk: boolean;
  call: Call;
  act: Act;
}) {
  const [name, setName] = useState('');
  const supported = passkeysSupported();
  return (
    <Card title={t('security.passkeys.title')}>
      <p>{t('security.passkeys.intro')}</p>
      {passkeys.length === 0 ? (
        <p>{t('security.passkeys.none')}</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {passkeys.map((p) => (
            <li
              key={p.id}
              style={{ padding: '8px 0', borderBottom: '1px solid var(--eds-color-border)' }}
            >
              <strong>{p.name}</strong>{' '}
              <span style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
                {p.lastUsedAt
                  ? t('security.passkeys.lastUsed', { date: date(p.lastUsedAt) })
                  : t('security.passkeys.created', { date: date(p.createdAt) })}
              </span>{' '}
              {mfaOk && (
                <Button
                  variant="secondary"
                  aria-label={`${t('common.remove')} ${p.name}`}
                  onClick={() =>
                    void act(
                      () => call(`/v1/me/mfa/passkeys/${p.id}`, { method: 'DELETE' }),
                      t('security.passkeys.removed'),
                    )
                  }
                >
                  {t('common.remove')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {supported ? (
        <form
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const options = await call<PublicKeyCredentialCreationOptionsJSON>(
                '/v1/me/mfa/passkeys/options',
                { method: 'POST' },
              );
              const response = await createPasskey(options);
              if (!response) throw new ApiError(0, 'cancelled', t('mfa.cancelled'));
              await call('/v1/me/mfa/passkeys', { body: { name: name.trim(), response } });
              setName('');
            }, t('security.passkeys.added'));
          }}
        >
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
  );
}

function RecoveryCard({
  me,
  call,
  onError,
  reload,
}: {
  me: Me;
  call: Call;
  onError: (m: string) => void;
  reload: () => Promise<void>;
}) {
  const [codes, setCodes] = useState<string[] | null>(null);
  const hasFactor = me.mfa.methods.some((m) => m !== 'recovery');
  let body: ReactNode;
  if (codes) {
    body = (
      <>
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
      </>
    );
  } else if (!hasFactor) {
    body = <p>{t('security.recovery.needFactor')}</p>;
  } else {
    body = (
      <>
        <p>{t('security.recovery.left', { count: me.mfa.recoveryCodesLeft })}</p>
        {me.mfa.satisfiedThisSession ? (
          <Button
            onClick={() =>
              void call<{ codes: string[] }>('/v1/me/mfa/recovery-codes', { method: 'POST' })
                .then((r) => {
                  setCodes(r.codes);
                  return reload();
                })
                .catch((e: unknown) => onError(describeError(e)))
            }
          >
            {t('security.recovery.generate')}
          </Button>
        ) : (
          <p>{t('security.verifyFirst')}</p>
        )}
      </>
    );
  }
  return (
    <Card title={t('security.recovery.title')}>
      <p>{t('security.recovery.intro')}</p>
      {body}
    </Card>
  );
}
