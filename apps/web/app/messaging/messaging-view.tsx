'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { type TimeWindow, WindowsEditor } from '../../components/windows-editor';
import { when } from '../../lib/comms';
import { useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Settings {
  officeHoursMode: 'hold' | 'block';
  officeHours: TimeWindow[];
  creditWarningLevel: number;
  smsSenderId: string | null;
  dltEntityId: string | null;
  smsTemplates: Record<string, string>;
  whatsappTemplates: Record<string, { name: string; language: string }>;
  kinds: string[];
  dltRequired: boolean;
  timezone: string;
}

interface Credits {
  balances: { sms: number; whatsapp: number };
  history: {
    id: string;
    channel: string;
    delta: number;
    balanceAfter: number;
    reason: string;
    note: string | null;
    at: string;
  }[];
  usage: { channel: string; day: string; credits: number; messages: number }[];
  stoppedForCredits: Record<string, number>;
}

/** Messaging settings, templates and SMS/WhatsApp credits (ADR 0011 §4, §5). */
export function MessagingView() {
  use(browser('Messaging settings belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('messaging.credits.manage');
  const settings = useResource<Settings>(tenant, allowed ? '/v1/messaging/settings' : null);
  const credits = useResource<Credits>(tenant, allowed ? '/v1/messaging/credits' : null);
  const [edited, setForm] = useState<Settings | null>(null);
  const form = edited ?? settings.data;
  const { notice, error, busy, run } = useAction();

  if (!tenant) return null;
  const patch = (p: Partial<Settings>) => form && setForm({ ...form, ...p });
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    const clean = <T,>(r: Record<string, T>, keep: (v: T) => boolean) =>
      Object.fromEntries(Object.entries(r).filter(([, v]) => keep(v)));
    void run(
      () =>
        regionApi<Settings>(tenant, '/v1/messaging/settings', {
          method: 'PUT',
          body: {
            officeHoursMode: form.officeHoursMode,
            officeHours: form.officeHours,
            creditWarningLevel: form.creditWarningLevel,
            smsSenderId: form.smsSenderId || null,
            dltEntityId: form.dltEntityId || null,
            smsTemplates: clean(form.smsTemplates, (v) => !!v),
            whatsappTemplates: clean(form.whatsappTemplates, (v) => !!v.name),
          },
        }),
      t('common.saved'),
      async () => {
        await settings.reload();
        setForm(null);
      },
    );
  };

  return (
    <PageShell title={t('messaging.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('messaging.title')}</h1>
      {(tenantError || settings.error || credits.error) && (
        <Alert tone="error">{tenantError ?? settings.error ?? credits.error}</Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {credits.data && (
        <Card title={t('messaging.credits')}>
          <p>
            {t('messaging.balance', {
              sms: credits.data.balances.sms,
              whatsapp: credits.data.balances.whatsapp,
            })}
          </p>
          {Object.entries(credits.data.stoppedForCredits).map(([ch, n]) => (
            <Alert key={ch} tone="warning">
              {t('messaging.stopped', { count: n, channel: ch.toUpperCase() })}
            </Alert>
          ))}
          {can('tenant.billing.manage') ? (
            <p>
              <Link href="/billing#credits">{t('messaging.buy')}</Link>
            </p>
          ) : (
            <p>{t('messaging.buyAsk')}</p>
          )}
          <h3 style={{ fontSize: 17 }}>{t('messaging.usage')}</h3>
          {!credits.data.usage.length ? (
            <p>{t('messaging.noUsage')}</p>
          ) : (
            <div
              role="region"
              aria-label={t('messaging.usage')}
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table>
                <thead>
                  <tr>
                    <th scope="col">{t('messaging.day')}</th>
                    <th scope="col">{t('messaging.channel')}</th>
                    <th scope="col">{t('messaging.messages')}</th>
                    <th scope="col">{t('messaging.creditsUsed')}</th>
                  </tr>
                </thead>
                <tbody>
                  {credits.data.usage.map((u) => (
                    <tr key={`${u.day}-${u.channel}`}>
                      <td>{u.day}</td>
                      <td>{u.channel.toUpperCase()}</td>
                      <td>{u.messages}</td>
                      <td>{u.credits}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <h3 style={{ fontSize: 17 }}>{t('messaging.history')}</h3>
          {!credits.data.history.length ? (
            <p>{t('messaging.noHistory')}</p>
          ) : (
            <ul>
              {credits.data.history.map((h) => (
                <li key={h.id}>
                  {when(h.at)} · {h.channel.toUpperCase()} · {h.delta > 0 ? `+${h.delta}` : h.delta}{' '}
                  ({t(`messaging.reason.${h.reason}` as 'messaging.reason.purchase')}) →{' '}
                  {h.balanceAfter}
                  {h.note ? ` · ${h.note}` : ''}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {form && (
        <form onSubmit={save}>
          <Card title={t('messaging.hours')}>
            <p>{t('chat.hoursZone', { zone: form.timezone })}</p>
            <SelectField
              label={t('messaging.afterHours')}
              value={form.officeHoursMode}
              onChange={(e) => patch({ officeHoursMode: e.target.value as 'hold' | 'block' })}
              options={[
                { value: 'hold', label: t('messaging.mode.hold') },
                { value: 'block', label: t('messaging.mode.block') },
              ]}
            />
            <WindowsEditor
              value={form.officeHours}
              onChange={(officeHours) => patch({ officeHours })}
            />
          </Card>
          <Card title={t('messaging.sms')}>
            <TextField
              label={t('messaging.warning')}
              hint={t('messaging.warningHint')}
              type="number"
              min={0}
              value={String(form.creditWarningLevel)}
              onChange={(e) => patch({ creditWarningLevel: Number(e.target.value) })}
            />
            <TextField
              label={t('messaging.senderId')}
              hint={t('messaging.senderIdHint')}
              value={form.smsSenderId ?? ''}
              onChange={(e) => patch({ smsSenderId: e.target.value })}
              pattern="[A-Za-z0-9]{3,11}"
            />
            {form.dltRequired && (
              <>
                <Alert>{t('messaging.dltNote')}</Alert>
                <TextField
                  label={t('messaging.dltEntity')}
                  value={form.dltEntityId ?? ''}
                  onChange={(e) => patch({ dltEntityId: e.target.value })}
                  pattern="[0-9]{6,30}"
                  inputMode="numeric"
                />
              </>
            )}
          </Card>
          <Card title={t('messaging.templates')}>
            <p>{t('messaging.templatesHint')}</p>
            {form.kinds.map((k) => {
              const wa = form.whatsappTemplates[k] ?? { name: '', language: 'en' };
              return (
                <fieldset
                  key={k}
                  style={{
                    border: 0,
                    borderTop: '1px solid var(--eds-color-border)',
                    padding: '8px 0 0',
                    margin: 0,
                    display: 'flex',
                    gap: 8,
                    flexWrap: 'wrap',
                    alignItems: 'flex-end',
                  }}
                >
                  <legend style={{ fontWeight: 600, padding: 0 }}>
                    <code>{k}</code>
                  </legend>
                  {form.dltRequired && (
                    <TextField
                      label={t('messaging.dltFor', { kind: k })}
                      value={form.smsTemplates[k] ?? ''}
                      pattern="[0-9]{6,30}"
                      inputMode="numeric"
                      onChange={(e) =>
                        patch({ smsTemplates: { ...form.smsTemplates, [k]: e.target.value } })
                      }
                    />
                  )}
                  <TextField
                    label={t('messaging.waNameFor', { kind: k })}
                    value={wa.name}
                    pattern="[a-z0-9_]{1,512}"
                    onChange={(e) =>
                      patch({
                        whatsappTemplates: {
                          ...form.whatsappTemplates,
                          [k]: { ...wa, name: e.target.value },
                        },
                      })
                    }
                  />
                  <TextField
                    label={t('messaging.waLanguageFor', { kind: k })}
                    value={wa.language}
                    pattern="[a-z]{2}(_[A-Z]{2})?"
                    onChange={(e) =>
                      patch({
                        whatsappTemplates: {
                          ...form.whatsappTemplates,
                          [k]: { ...wa, language: e.target.value },
                        },
                      })
                    }
                  />
                </fieldset>
              );
            })}
          </Card>
          <Button type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
        </form>
      )}
    </PageShell>
  );
}
