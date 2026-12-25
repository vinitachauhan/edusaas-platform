'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, MfaStep, type SecondFactor, SelectField, TextField } from '@edusaas/ui';
import { apiRequest, passkeysSupported } from '@edusaas/web-client';
import {
  assertionFor,
  type SignupOrganisation,
  signupComplete,
  signupStart,
  verifyMfaCode,
  verifyMfaPasskey,
} from '../../lib/edge';
import { TENANT_DOMAIN } from '../../lib/config';
import { describeError } from '../../lib/errors';
import { setCurrentTenant } from '../../lib/tenant';

const ORG_TYPES: SignupOrganisation['orgType'][] = [
  'school',
  'college',
  'coaching',
  'tuition',
  'individual',
];
const DEFAULT_TZ: Record<string, string> = { IN: 'Asia/Kolkata', US: 'America/New_York' };

type Step =
  | { kind: 'details' }
  | { kind: 'code'; signupId: string }
  | { kind: 'mfa'; mfaToken: string; methods: SecondFactor[]; tenant: OpenTenant };

interface OpenTenant {
  id: string;
  region: 'in' | 'us';
}

/** Turns a name into a suggested web address: "St. Mary's School" → "st-marys-school". */
const suggest = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/[\s-]+/g, '-')
    .slice(0, 40)
    .replace(/^-|-$/g, '');

/**
 * Self-serve signup (Flow 1): organisation details and the owner's email or mobile,
 * a one-time code, then straight into the new organisation's billing page with the
 * 21-day trial running.
 */
export function SignupFlow() {
  use(browser('Signup keeps the new organisation in this tab and reads the browser time zone.'));
  const router = useRouter();
  const [step, setStep] = useState<Step>({ kind: 'details' });
  const [country, setCountry] = useState('IN');
  const [name, setName] = useState('');
  const [subdomain, setSubdomain] = useState('');
  const [subdomainTouched, setSubdomainTouched] = useState(false);
  const [orgType, setOrgType] = useState<SignupOrganisation['orgType']>('school');
  const [ownerName, setOwnerName] = useState('');
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const timezone = () => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // A browser in another country still gets the organisation's own default.
    if (country === 'IN') return 'Asia/Kolkata';
    return tz?.startsWith('America/') || tz?.startsWith('Pacific/Honolulu')
      ? tz
      : DEFAULT_TZ[country]!;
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

  /** Exchanges an edge assertion for the region's session and opens the organisation. */
  const open = async (tenant: OpenTenant) => {
    const a = await assertionFor(tenant.region);
    await apiRequest(a.apiUrl, '/v1/auth/session', { body: { assertion: a.assertion } });
    setCurrentTenant({ tenantId: tenant.id, name, region: tenant.region, apiUrl: a.apiUrl });
    router.push('/billing?welcome=1');
  };

  const sendCode = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await signupStart(identifier, country);
      setStep({ kind: 'code', signupId: r.signupId });
    });
  };

  const complete = (e: FormEvent) => {
    e.preventDefault();
    if (step.kind !== 'code') return;
    void run(async () => {
      const r = await signupComplete({
        signupId: step.signupId,
        code,
        country,
        organisation: { name, subdomain, orgType, timezone: timezone() },
        owner: { displayName: ownerName },
      });
      const tenant = { id: r.tenant.id, region: r.tenant.region };
      if (r.status === 'mfa_required')
        setStep({ kind: 'mfa', mfaToken: r.mfaToken, methods: r.methods, tenant });
      else await open(tenant);
    });
  };

  if (step.kind === 'mfa') {
    return (
      <>
        <Alert>{t('signup.mfa')}</Alert>
        <MfaStep
          methods={step.methods}
          passkeysSupported={passkeysSupported()}
          describeError={describeError}
          onPasskey={async () => {
            const ok = await verifyMfaPasskey(step.mfaToken);
            if (ok) await open(step.tenant);
            return ok;
          }}
          onCode={async (c) => {
            await verifyMfaCode(step.mfaToken, c);
            await open(step.tenant);
          }}
        />
      </>
    );
  }

  if (step.kind === 'code') {
    return (
      <form onSubmit={complete} noValidate>
        <p>{t('signup.codeSent', { identifier })}</p>
        {error && <Alert tone="error">{error}</Alert>}
        <TextField
          label={t('auth.otp.label')}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        />
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Button type="submit" disabled={busy || code.length !== 6}>
            {busy ? t('signup.creating') : t('signup.create')}
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setStep({ kind: 'details' })}>
            {t('common.back')}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={sendCode} noValidate>
      <p>{t('signup.intro')}</p>
      {error && <Alert tone="error">{error}</Alert>}
      <SelectField
        label={t('signup.country')}
        hint={t('signup.country.hint')}
        value={country}
        onChange={(e) => setCountry(e.target.value)}
        options={[
          { value: 'IN', label: t('signup.country.IN') },
          { value: 'US', label: t('signup.country.US') },
        ]}
      />
      <TextField
        label={t('signup.orgName')}
        autoComplete="organization"
        required
        maxLength={200}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          if (!subdomainTouched) setSubdomain(suggest(e.target.value));
        }}
      />
      <SelectField
        label={t('signup.orgType')}
        value={orgType}
        onChange={(e) => setOrgType(e.target.value as SignupOrganisation['orgType'])}
        options={ORG_TYPES.map((o) => ({
          value: o,
          label: t(`signup.orgType.${o}` as MessageKey),
        }))}
      />
      <TextField
        label={t('signup.subdomain')}
        hint={t('signup.subdomain.hint', {
          address: `${subdomain || 'your-school'}.${TENANT_DOMAIN}`,
        })}
        required
        autoCapitalize="none"
        spellCheck={false}
        maxLength={63}
        value={subdomain}
        onChange={(e) => {
          setSubdomainTouched(true);
          setSubdomain(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''));
        }}
      />
      <TextField
        label={t('signup.ownerName')}
        autoComplete="name"
        required
        maxLength={200}
        value={ownerName}
        onChange={(e) => setOwnerName(e.target.value)}
      />
      <TextField
        label={t('auth.identifier.label')}
        hint={t('signup.identifier.hint')}
        autoComplete="username"
        required
        maxLength={254}
        value={identifier}
        onChange={(e) => setIdentifier(e.target.value)}
      />
      <p style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>{t('signup.trial')}</p>
      <Button
        type="submit"
        disabled={
          busy ||
          name.trim().length < 2 ||
          subdomain.length < 3 ||
          !ownerName.trim() ||
          identifier.trim().length < 3
        }
      >
        {busy ? t('common.loading') : t('signup.sendCode')}
      </Button>
      <p style={{ marginTop: 24 }}>
        {t('signup.haveAccount')} <Link href="/sign-in">{t('common.signIn')}</Link>
      </p>
    </form>
  );
}
