'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Settings {
  receiptPrefix: string;
  fyStartMonth: number;
  remindersEnabled: boolean;
  reminderOffsets: number[];
  reminderChannels: string[];
  platformMode: boolean;
  simulatedGateway: boolean;
}

interface Account {
  id: string;
  provider: string;
  mode: string;
  label: string;
  keyId: string | null;
  hasSecret: boolean;
  hasWebhookSecret: boolean;
  connectedAccountId: string | null;
  status: string;
  webhookUrl: string;
}

const CHANNELS = ['in_app', 'sms', 'email'] as const;
const month = (m: number) =>
  new Intl.DateTimeFormat(undefined, { month: 'long', timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, m - 1, 1)),
  );

/** Receipts, reminders and the organisation's own gateway accounts (ADR 0010 §4, §6, §9). */
interface SettingsForm {
  receiptPrefix: string;
  fyStartMonth: string;
  remindersEnabled: boolean;
  offsets: string;
  channels: string[];
}

export function FeeSettingsView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.structure.manage');
  const settings = useResource<Settings>(tenant, allowed ? '/v1/fees/settings' : null);
  const accounts = useResource<{
    accounts: Account[];
    platformMode: boolean;
    simulatedGateway: boolean;
  }>(tenant, allowed ? '/v1/fees/gateway-accounts' : null);
  const [edited, setForm] = useState<SettingsForm | null>(null);
  const [acct, setAcct] = useState({
    provider: 'razorpay',
    mode: 'own',
    label: '',
    keyId: '',
    secret: '',
    webhookSecret: '',
    connectedAccountId: '',
  });
  const { notice, error, busy, run } = useAction();
  const loaded = settings.data;
  const form: SettingsForm | null =
    edited ??
    (loaded
      ? {
          receiptPrefix: loaded.receiptPrefix,
          fyStartMonth: String(loaded.fyStartMonth),
          remindersEnabled: loaded.remindersEnabled,
          offsets: loaded.reminderOffsets.join(', '),
          channels: loaded.reminderChannels,
        }
      : null);
  if (!tenant) return null;

  const offsets = (form?.offsets ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map(Number);
  const save = () =>
    form &&
    run(
      () =>
        regionApi(tenant, '/v1/fees/settings', {
          method: 'PUT',
          body: {
            receiptPrefix: form.receiptPrefix.toUpperCase(),
            fyStartMonth: Number(form.fyStartMonth),
            remindersEnabled: form.remindersEnabled,
            reminderOffsets: offsets,
            reminderChannels: form.channels,
          },
        }),
      t('fees.settingsSaved'),
      settings.reload,
    );

  const addAccount = () =>
    run(
      () =>
        regionApi(tenant, '/v1/fees/gateway-accounts', {
          method: 'POST',
          body: Object.fromEntries(Object.entries(acct).filter(([, v]) => v !== '')),
        }),
      t('fees.accountAdded'),
      async () => {
        setAcct({
          provider: 'razorpay',
          mode: 'own',
          label: '',
          keyId: '',
          secret: '',
          webhookSecret: '',
          connectedAccountId: '',
        });
        await accounts.reload();
      },
    );

  const toggle = (a: Account) =>
    run(
      () =>
        regionApi(tenant, `/v1/fees/gateway-accounts/${a.id}`, {
          method: 'PATCH',
          body: { status: a.status === 'active' ? 'disabled' : 'active' },
        }),
      t('fees.accountChanged'),
      accounts.reload,
    );

  const providers = [
    { value: 'razorpay', label: 'Razorpay' },
    { value: 'stripe', label: 'Stripe' },
    ...(accounts.data?.simulatedGateway
      ? [{ value: 'simulated', label: t('fees.simulated') }]
      : []),
  ];
  const own = acct.mode === 'own' && acct.provider !== 'simulated';

  return (
    <PageShell title={t('fees.settings')}>
      <p>
        <Link href="/fees">{t('fees.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('fees.settings')}</h1>
      {(tenantError || settings.error || accounts.error) && (
        <Alert tone="error">{tenantError ?? settings.error ?? accounts.error}</Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {form && (
        <Card title={t('fees.receiptsAndReminders')}>
          <TextField
            label={t('fees.receiptPrefix')}
            value={form.receiptPrefix}
            maxLength={8}
            onChange={(e) => setForm({ ...form, receiptPrefix: e.target.value })}
            hint={t('fees.receiptPrefixHint')}
          />
          <SelectField
            label={t('fees.fyStart')}
            value={form.fyStartMonth}
            onChange={(e) => setForm({ ...form, fyStartMonth: e.target.value })}
            options={Array.from({ length: 12 }, (_, i) => ({
              value: String(i + 1),
              label: month(i + 1),
            }))}
          />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={form.remindersEnabled}
              onChange={(e) => setForm({ ...form, remindersEnabled: e.target.checked })}
              style={{ width: 22, height: 22 }}
            />
            {t('fees.remindersEnabled')}
          </label>
          <TextField
            label={t('fees.reminderOffsets')}
            value={form.offsets}
            onChange={(e) => setForm({ ...form, offsets: e.target.value })}
            hint={t('fees.reminderOffsetsHint')}
          />
          <fieldset
            style={{ border: '1px solid var(--eds-color-border)', padding: 12, marginBottom: 16 }}
          >
            <legend style={{ fontWeight: 600 }}>{t('fees.reminderChannels')}</legend>
            {CHANNELS.map((ch) => (
              <label
                key={ch}
                style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 8 }}
              >
                <input
                  type="checkbox"
                  checked={form.channels.includes(ch)}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      channels: e.target.checked
                        ? [...form.channels, ch]
                        : form.channels.filter((x) => x !== ch),
                    })
                  }
                  style={{ width: 22, height: 22 }}
                />
                {t(`fees.channel.${ch}`)}
              </label>
            ))}
          </fieldset>
          <Button
            disabled={
              busy ||
              !/^[A-Za-z0-9]{1,8}$/.test(form.receiptPrefix) ||
              offsets.some((o) => !Number.isInteger(o)) ||
              !form.channels.length
            }
            onClick={() => void save()}
          >
            {t('fees.saveSettings')}
          </Button>
        </Card>
      )}

      {accounts.data && (
        <Card title={t('fees.gatewayAccounts')}>
          <p style={{ marginTop: 0 }}>{t('fees.gatewayIntro')}</p>
          {!accounts.data.accounts.length && <p>{t('fees.noAccounts')}</p>}
          {accounts.data.accounts.map((a) => (
            <div
              key={a.id}
              style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
            >
              <p style={{ margin: 0 }}>
                <strong>{a.label}</strong> ·{' '}
                {a.provider === 'simulated' ? t('fees.simulated') : a.provider} ·{' '}
                {a.mode === 'platform' ? t('fees.mode.platform') : t('fees.mode.bypass')} ·{' '}
                {a.status === 'active' ? t('fees.active') : t('fees.disabled')}
              </p>
              <p style={{ margin: '4px 0', wordBreak: 'break-all' }}>
                {t('fees.webhookUrl')}: <code>{a.webhookUrl}</code>
              </p>
              <Button variant="secondary" disabled={busy} onClick={() => void toggle(a)}>
                {a.status === 'active' ? t('fees.disable') : t('fees.enable')}
                <span className="eds-sr-only"> {a.label}</span>
              </Button>
            </div>
          ))}
          <h3 style={{ fontSize: 18 }}>{t('fees.addAccount')}</h3>
          <SelectField
            label={t('fees.provider')}
            value={acct.provider}
            onChange={(e) => setAcct({ ...acct, provider: e.target.value })}
            options={providers}
          />
          {accounts.data.platformMode && (
            <SelectField
              label={t('fees.modeLabel')}
              value={acct.mode}
              onChange={(e) => setAcct({ ...acct, mode: e.target.value })}
              options={[
                { value: 'own', label: t('fees.mode.bypass') },
                { value: 'platform', label: t('fees.mode.platform') },
              ]}
            />
          )}
          <TextField
            label={t('fees.accountLabel')}
            value={acct.label}
            maxLength={80}
            onChange={(e) => setAcct({ ...acct, label: e.target.value })}
          />
          {own && (
            <>
              <TextField
                label={t('fees.keyId')}
                value={acct.keyId}
                autoComplete="off"
                onChange={(e) => setAcct({ ...acct, keyId: e.target.value })}
              />
              <TextField
                label={t('fees.keySecret')}
                type="password"
                value={acct.secret}
                autoComplete="new-password"
                onChange={(e) => setAcct({ ...acct, secret: e.target.value })}
              />
              <TextField
                label={t('fees.webhookSecret')}
                type="password"
                value={acct.webhookSecret}
                autoComplete="new-password"
                onChange={(e) => setAcct({ ...acct, webhookSecret: e.target.value })}
              />
            </>
          )}
          {acct.mode === 'platform' && acct.provider !== 'simulated' && (
            <TextField
              label={t('fees.connectedAccount')}
              value={acct.connectedAccountId}
              onChange={(e) => setAcct({ ...acct, connectedAccountId: e.target.value })}
            />
          )}
          <Button
            disabled={busy || !acct.label.trim() || (own && (!acct.secret || !acct.webhookSecret))}
            onClick={() => void addAccount()}
          >
            {t('fees.addAccountButton')}
          </Button>
        </Card>
      )}
    </PageShell>
  );
}
