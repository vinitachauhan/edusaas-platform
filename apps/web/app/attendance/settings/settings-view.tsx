'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import { statusLabel } from '../../../lib/attendance';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Settings {
  dailyLockTime: string;
  periodLockMinutes: number;
  alertStatuses: ('absent' | 'late' | 'half_day')[];
  alertPeriodAbsence: boolean;
  alertChannels: ('in_app' | 'sms' | 'email')[];
}

const ALERTABLE = ['absent', 'late', 'half_day'] as const;
const CHANNELS = ['in_app', 'sms', 'email'] as const;

/** When registers lock and what parents are told (ADR 0008 §6, §9–10). */
export function SettingsView() {
  use(browser('Settings belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('tenant.settings.manage');
  const data = useResource<Settings>(tenant, allowed ? '/v1/attendance/settings' : null);
  const [edited, setForm] = useState<Settings | null>(null);
  const form = edited ?? data.data;
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const toggle = <K extends 'alertStatuses' | 'alertChannels'>(k: K, v: Settings[K][number]) =>
    form &&
    setForm({
      ...form,
      [k]: (form[k] as string[]).includes(v)
        ? (form[k] as string[]).filter((x) => x !== v)
        : [...(form[k] as string[]), v],
    });

  return (
    <PageShell title={t('attendance.settings')}>
      <p>
        <Link href="/attendance">{t('attendance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('attendance.settings')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {form && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(
              () => regionApi(tenant, '/v1/attendance/settings', { method: 'PATCH', body: form }),
              t('common.saved'),
              data.reload,
            );
          }}
        >
          <Card title={t('settings.lock')}>
            <TextField
              label={t('settings.dailyLock')}
              hint={t('settings.dailyLockHint')}
              type="time"
              value={form.dailyLockTime}
              required
              onChange={(e) => setForm({ ...form, dailyLockTime: e.target.value })}
            />
            <TextField
              label={t('settings.periodLock')}
              hint={t('settings.periodLockHint')}
              type="number"
              min={0}
              max={10080}
              value={String(form.periodLockMinutes)}
              required
              onChange={(e) => setForm({ ...form, periodLockMinutes: Number(e.target.value) })}
            />
          </Card>
          <Card title={t('settings.alerts')}>
            <fieldset style={{ border: 0, padding: 0 }}>
              <legend style={{ fontWeight: 600 }}>{t('settings.alertWhen')}</legend>
              {ALERTABLE.map((s) => (
                <label
                  key={s}
                  style={{ display: 'flex', gap: 8, minHeight: 44, alignItems: 'center' }}
                >
                  <input
                    type="checkbox"
                    checked={form.alertStatuses.includes(s)}
                    onChange={() => toggle('alertStatuses', s)}
                  />
                  {statusLabel(s)}
                </label>
              ))}
            </fieldset>
            <label style={{ display: 'flex', gap: 8, minHeight: 44, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={form.alertPeriodAbsence}
                onChange={() => setForm({ ...form, alertPeriodAbsence: !form.alertPeriodAbsence })}
              />
              {t('settings.periodAlerts')}
            </label>
            <fieldset style={{ border: 0, padding: 0 }}>
              <legend style={{ fontWeight: 600 }}>{t('settings.channels')}</legend>
              {CHANNELS.map((c) => (
                <label
                  key={c}
                  style={{ display: 'flex', gap: 8, minHeight: 44, alignItems: 'center' }}
                >
                  <input
                    type="checkbox"
                    checked={form.alertChannels.includes(c)}
                    onChange={() => toggle('alertChannels', c)}
                  />
                  {t(`settings.channel.${c}`)}
                </label>
              ))}
            </fieldset>
            <p>{t('settings.alertPrivacy')}</p>
          </Card>
          <Button type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
        </form>
      )}
    </PageShell>
  );
}
