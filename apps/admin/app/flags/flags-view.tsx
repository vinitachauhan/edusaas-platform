'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { SelectField } from '../../components/select';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff } from '../../lib/staff';

type Kind = 'tenant' | 'plan' | 'org_type' | 'percentage';
interface Flag {
  key: string;
  description: string;
  defaultEnabled: boolean;
  rules: Array<{
    id: string;
    kind: Kind;
    value: string | null;
    percent: number | null;
    enabled: boolean;
  }>;
}
const KINDS: Kind[] = ['tenant', 'plan', 'org_type', 'percentage'];

/** Feature flags (ADR 0004): tenant > plan > org type > percentage > default. */
export function FlagsView() {
  const { can, me } = useStaff();
  const canManage =
    can('flags.manage') || (can('flags.manage_nonprod') && me.environment !== 'production');
  const [flags, setFlags] = useState<Flag[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [nf, setNf] = useState({ key: '', description: '', defaultEnabled: false });

  const load = useCallback(
    () =>
      cp<Flag[]>('/v1/flags')
        .then(setFlags)
        .catch((e: unknown) => setNotice(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const run = (p: Promise<unknown>) =>
    p
      .then(() => {
        setNotice(null);
        return load();
      })
      .catch((e: unknown) => setNotice(describeError(e)));

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(cp('/v1/flags', { body: nf })).then(() =>
      setNf({ key: '', description: '', defaultEnabled: false }),
    );
  };

  return (
    <>
      <p>{t('admin.flags.intro')}</p>
      {notice && <Alert tone="error">{notice}</Alert>}
      {flags.map((f) => (
        <Card key={f.key} title={f.key}>
          <p>{f.description}</p>
          <p>
            {t('admin.flags.default')}:{' '}
            <strong>{f.defaultEnabled ? t('admin.flags.on') : t('admin.flags.off')}</strong>{' '}
            {canManage && (
              <Button
                variant="secondary"
                onClick={() =>
                  void run(
                    cp(`/v1/flags/${f.key}`, {
                      method: 'PATCH',
                      body: { defaultEnabled: !f.defaultEnabled },
                    }),
                  )
                }
              >
                {f.defaultEnabled ? t('admin.flags.off') : t('admin.flags.on')}
              </Button>
            )}
          </p>
          <h3 style={{ fontSize: 16 }}>{t('admin.flags.rules')}</h3>
          {f.rules.length === 0 ? (
            <p>{t('admin.flags.noRules')}</p>
          ) : (
            <ul>
              {f.rules.map((r) => (
                <li key={r.id}>
                  {t(`admin.flags.kind.${r.kind}` as MessageKey)}:{' '}
                  <code>{r.kind === 'percentage' ? `${r.percent}%` : r.value}</code> →{' '}
                  <strong>{r.enabled ? t('admin.flags.on') : t('admin.flags.off')}</strong>{' '}
                  {canManage && (
                    <Button
                      variant="secondary"
                      onClick={() =>
                        void run(cp(`/v1/flags/${f.key}/rules/${r.id}`, { method: 'DELETE' }))
                      }
                    >
                      {t('common.remove')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <RuleForm onAdd={(body) => run(cp(`/v1/flags/${f.key}/rules`, { body }))} />
          )}
        </Card>
      ))}
      {canManage && (
        <Card title={t('admin.flags.create')}>
          <form onSubmit={create} noValidate>
            <TextField
              label={t('admin.flags.key')}
              hint="lower_case.with-dots"
              value={nf.key}
              onChange={(e) => setNf({ ...nf, key: e.target.value })}
            />
            <TextField
              label={t('admin.flags.description')}
              value={nf.description}
              onChange={(e) => setNf({ ...nf, description: e.target.value })}
            />
            <label style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
              <input
                type="checkbox"
                checked={nf.defaultEnabled}
                onChange={(e) => setNf({ ...nf, defaultEnabled: e.target.checked })}
              />
              {t('admin.flags.default')}
            </label>
            <Button type="submit" disabled={!nf.key}>
              {t('admin.flags.create')}
            </Button>
          </form>
        </Card>
      )}
    </>
  );
}

function RuleForm({ onAdd }: { onAdd: (body: object) => Promise<unknown> }) {
  const [kind, setKind] = useState<Kind>('tenant');
  const [value, setValue] = useState('');
  const [enabled, setEnabled] = useState(true);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onAdd(
      kind === 'percentage' ? { kind, percent: Number(value), enabled } : { kind, value, enabled },
    ).then(() => setValue(''));
  };
  return (
    <form
      onSubmit={submit}
      noValidate
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        columnGap: 12,
        alignItems: 'end',
      }}
    >
      <SelectField
        label={t('admin.flags.kind')}
        value={kind}
        onChange={(e) => setKind(e.target.value as Kind)}
        options={KINDS.map((k) => ({ value: k, label: t(`admin.flags.kind.${k}` as MessageKey) }))}
      />
      <TextField
        label={kind === 'percentage' ? t('admin.flags.percent') : t('admin.flags.value')}
        type={kind === 'percentage' ? 'number' : 'text'}
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <label style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        {t('admin.flags.enabled')}
      </label>
      <div style={{ marginBottom: 16 }}>
        <Button type="submit" variant="secondary" disabled={!value}>
          {t('admin.flags.addRule')}
        </Button>
      </div>
    </form>
  );
}
