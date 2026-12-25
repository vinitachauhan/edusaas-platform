'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { toMajor, toMinor } from '../../lib/money';
import { useStaff } from '../../lib/staff';

type Cycle = 'monthly' | 'annual';
interface Price {
  id: string;
  cycle: Cycle;
  slabMin: number;
  slabMax: number | null;
  unitUsdMinor: string | null;
}
interface Plan {
  key: string;
  name: string;
  description: string;
  modules: string[];
  features: string[];
  limits: Record<string, number | null>;
  minBilledStudents: number;
  graceDays: number;
  readOnlyDays: number;
  isPublic: boolean;
  sort: number;
  archived: boolean;
  prices: Price[];
}
interface Catalogue {
  plans: Plan[];
  modules: string[];
  features: string[];
  limitKeys: string[];
}
interface Settings {
  trialDays: number;
  defaultPlan: string;
  retryDays: number[];
  trialReminderDays: number;
  overCapNights: number;
  quoteValidHours: number;
}
interface Addon {
  key: string;
  name: string;
  description: string;
  kind: 'recurring' | 'one_time';
  unitLabel: string;
  monthlyUsdMinor: string | null;
  annualUsdMinor: string | null;
  oneTimeUsdMinor: string | null;
  grants: Record<string, unknown>;
  plans: string[] | null;
  archived: boolean;
}

/** Plans, USD slabs, add-ons and trial/dunning settings: editable without a release. */
export function PlansView() {
  const { can } = useStaff();
  const [cat, setCat] = useState<Catalogue | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [addons, setAddons] = useState<Addon[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(() => {
    return Promise.all([
      cp<Catalogue>('/v1/billing/plans'),
      cp<Settings>('/v1/billing/settings'),
      cp<Addon[]>('/v1/billing/addons'),
    ])
      .then(([c, s, a]) => {
        setCat(c);
        setSettings(s);
        setAddons(a);
      })
      .catch((e: unknown) => {
        setError(describeError(e));
      });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done: MessageKey) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(t(done));
      await load();
    } catch (e) {
      setError(describeError(e));
    }
  };

  if (!cat || !settings)
    return error ? <Alert tone="error">{error}</Alert> : <p>{t('common.loading')}</p>;
  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <SettingsCard
        settings={settings}
        plans={cat.plans}
        canEdit={can('settings.manage', 'plans.manage')}
        onSave={(s) => act(() => cp('/v1/billing/settings', { body: s }), 'admin.saved')}
      />
      {cat.plans.map((p) => (
        <Card key={p.key} title={`${p.name}${p.archived ? ` · ${t('admin.plans.archived')}` : ''}`}>
          <p style={{ margin: '0 0 8px', color: 'var(--eds-color-text-muted)' }}>
            <code>{p.key}</code> · {p.description}
          </p>
          <p style={{ margin: '0 0 8px' }}>
            {t('admin.plans.summary', {
              min: p.minBilledStudents,
              grace: p.graceDays,
              readOnly: p.readOnlyDays,
              limits: Object.entries(p.limits)
                .map(([k, v]) => `${k}: ${v ?? '∞'}`)
                .join(', '),
            })}
          </p>
          <SlabTable
            plan={p}
            canEdit={can('pricing.manage')}
            onSave={(cycle, slabs) =>
              act(
                () => cp(`/v1/billing/plans/${p.key}/prices`, { body: { cycle, slabs } }),
                'admin.saved',
              )
            }
          />
          {can('plans.manage') && (
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <Button
                variant="secondary"
                onClick={() => setEditing(editing === p.key ? null : p.key)}
              >
                {t('common.edit')}
              </Button>
              <Button
                variant="secondary"
                onClick={() =>
                  void act(
                    () =>
                      cp(`/v1/billing/plans/${p.key}/archive`, { body: { archived: !p.archived } }),
                    'admin.saved',
                  )
                }
              >
                {p.archived ? t('admin.plans.restore') : t('admin.plans.archive')}
              </Button>
            </div>
          )}
          {editing === p.key && (
            <PlanForm
              plan={p}
              cat={cat}
              onSave={(body) =>
                act(async () => {
                  await cp(`/v1/billing/plans/${p.key}`, { body });
                  setEditing(null);
                }, 'admin.saved')
              }
            />
          )}
        </Card>
      ))}
      {can('plans.manage') && (
        <Card title={t('admin.plans.new')}>
          <NewPlan
            cat={cat}
            onSave={(key, body) =>
              act(() => cp(`/v1/billing/plans/${key}`, { body }), 'admin.saved')
            }
          />
        </Card>
      )}
      <Card title={t('admin.addons.title')}>
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.addons.name')}</th>
              <th scope="col">{t('admin.addons.kind')}</th>
              <th scope="col">{t('admin.addons.prices')}</th>
              <th scope="col">{t('admin.actions')}</th>
            </tr>
          </thead>
          <tbody>
            {addons.map((a) => (
              <AddonRow
                key={a.key}
                addon={a}
                canEdit={can('plans.manage')}
                onSave={(body) =>
                  act(() => cp(`/v1/billing/addons/${a.key}`, { body }), 'admin.saved')
                }
                onArchive={() =>
                  act(
                    () =>
                      cp(`/v1/billing/addons/${a.key}/archive`, {
                        body: { archived: !a.archived },
                      }),
                    'admin.saved',
                  )
                }
              />
            ))}
          </tbody>
        </table>
      </Card>
    </>
  );
}

function SettingsCard({
  settings,
  plans,
  canEdit,
  onSave,
}: {
  settings: Settings;
  plans: Plan[];
  canEdit: boolean;
  onSave: (s: Settings) => Promise<void>;
}) {
  const [s, setS] = useState(settings);
  const [retry, setRetry] = useState(settings.retryDays.join(', '));
  const num = (k: keyof Settings) => ({
    type: 'number',
    min: 0,
    value: String(s[k]),
    disabled: !canEdit,
    onChange: (e: { target: { value: string } }) => setS({ ...s, [k]: Number(e.target.value) }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave({
      ...s,
      retryDays: retry
        .split(',')
        .map((d) => Number(d.trim()))
        .filter((d) => Number.isFinite(d)),
    });
  };
  return (
    <Card title={t('admin.plans.settings')}>
      <form onSubmit={submit}>
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '0 16px',
          }}
        >
          <TextField label={t('admin.plans.trialDays')} {...num('trialDays')} />
          <TextField label={t('admin.plans.reminderDays')} {...num('trialReminderDays')} />
          <TextField label={t('admin.plans.overCapNights')} {...num('overCapNights')} />
          <TextField label={t('admin.plans.quoteHours')} {...num('quoteValidHours')} />
          <TextField
            label={t('admin.plans.retryDays')}
            hint={t('admin.plans.retryDays.hint')}
            value={retry}
            disabled={!canEdit}
            onChange={(e) => setRetry(e.target.value)}
          />
          <div style={{ display: 'grid', gap: 4, marginBottom: 16 }}>
            <label htmlFor="default-plan" style={{ fontWeight: 600 }}>
              {t('admin.plans.defaultPlan')}
            </label>
            <select
              id="default-plan"
              value={s.defaultPlan}
              disabled={!canEdit}
              onChange={(e) => setS({ ...s, defaultPlan: e.target.value })}
              style={{ minHeight: 44, font: 'inherit' }}
            >
              {plans
                .filter((p) => !p.archived)
                .map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.name}
                  </option>
                ))}
            </select>
          </div>
        </div>
        {canEdit && <Button type="submit">{t('common.save')}</Button>}
      </form>
    </Card>
  );
}

function SlabTable({
  plan,
  canEdit,
  onSave,
}: {
  plan: Plan;
  canEdit: boolean;
  onSave: (cycle: Cycle, slabs: unknown[]) => Promise<void>;
}) {
  const [cycle, setCycle] = useState<Cycle>('monthly');
  const rows = plan.prices.filter((p) => p.cycle === cycle).sort((a, b) => a.slabMin - b.slabMin);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [bad, setBad] = useState(false);
  const value = (p: Price) => draft[p.id] ?? toMajor(p.unitUsdMinor);
  const save = () => {
    try {
      const slabs = rows.map((r) => ({
        slabMin: r.slabMin,
        slabMax: r.slabMax,
        unitUsdMinor: toMinor(value(r)),
      }));
      setBad(false);
      void onSave(cycle, slabs).then(() => setDraft({}));
    } catch {
      setBad(true);
    }
  };
  return (
    <div style={{ marginBottom: 16 }}>
      <div
        role="group"
        aria-label={t('admin.plans.cycle')}
        style={{ display: 'flex', gap: 8, marginBottom: 8 }}
      >
        {(['monthly', 'annual'] as const).map((c) => (
          <Button
            key={c}
            variant={c === cycle ? 'primary' : 'secondary'}
            aria-pressed={c === cycle}
            onClick={() => setCycle(c)}
          >
            {t(`billing.cycle.${c}` as MessageKey)}
          </Button>
        ))}
      </div>
      {bad && <Alert tone="error">{t('admin.plans.badPrice')}</Alert>}
      <table className="eds-table">
        <caption style={{ textAlign: 'left' }}>
          {t('admin.plans.slabs', { plan: plan.name })}
        </caption>
        <thead>
          <tr>
            <th scope="col">{t('admin.plans.slab')}</th>
            <th scope="col">{t('admin.plans.unitUsd')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{r.slabMax === null ? `${r.slabMin}+` : `${r.slabMin}–${r.slabMax}`}</td>
              <td>
                <input
                  aria-label={t('admin.plans.unitFor', {
                    slab: r.slabMax === null ? `${r.slabMin}+` : `${r.slabMin}–${r.slabMax}`,
                  })}
                  inputMode="decimal"
                  placeholder={t('admin.plans.custom')}
                  value={value(r)}
                  disabled={!canEdit}
                  onChange={(e) => setDraft({ ...draft, [r.id]: e.target.value })}
                  style={{ minHeight: 36, font: 'inherit', width: 120 }}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
        {t('admin.plans.slabsHint')}
      </p>
      {canEdit && <Button onClick={save}>{t('admin.plans.savePrices')}</Button>}
    </div>
  );
}

function planBody(p: Omit<Plan, 'key' | 'archived' | 'prices'>) {
  return {
    name: p.name,
    description: p.description,
    modules: p.modules,
    features: p.features,
    limits: p.limits,
    minBilledStudents: p.minBilledStudents,
    graceDays: p.graceDays,
    readOnlyDays: p.readOnlyDays,
    isPublic: p.isPublic,
    sort: p.sort,
  };
}

function PlanForm({
  plan,
  cat,
  onSave,
}: {
  plan: Omit<Plan, 'key' | 'archived' | 'prices'>;
  cat: Catalogue;
  onSave: (body: unknown) => Promise<void>;
}) {
  const [p, setP] = useState(plan);
  const toggle = (list: 'modules' | 'features', v: string) =>
    setP({ ...p, [list]: p[list].includes(v) ? p[list].filter((x) => x !== v) : [...p[list], v] });
  const n = (k: 'minBilledStudents' | 'graceDays' | 'readOnlyDays' | 'sort') => ({
    type: 'number',
    min: 0,
    value: String(p[k]),
    onChange: (e: { target: { value: string } }) => setP({ ...p, [k]: Number(e.target.value) }),
  });
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void onSave(planBody(p));
      }}
      style={{ marginTop: 16 }}
    >
      <TextField
        label={t('admin.plans.name')}
        value={p.name}
        onChange={(e) => setP({ ...p, name: e.target.value })}
      />
      <TextField
        label={t('admin.plans.description')}
        value={p.description}
        onChange={(e) => setP({ ...p, description: e.target.value })}
      />
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
          gap: '0 16px',
        }}
      >
        <TextField label={t('admin.plans.minBilled')} {...n('minBilledStudents')} />
        <TextField label={t('admin.plans.grace')} {...n('graceDays')} />
        <TextField label={t('admin.plans.readOnlyDays')} {...n('readOnlyDays')} />
        <TextField label={t('admin.plans.sort')} {...n('sort')} />
        {cat.limitKeys.map((k) => (
          <TextField
            key={k}
            label={t('admin.plans.limit', { key: k })}
            hint={t('admin.plans.limit.hint')}
            inputMode="numeric"
            value={p.limits[k] === null || p.limits[k] === undefined ? '' : String(p.limits[k])}
            onChange={(e) =>
              setP({
                ...p,
                limits: { ...p.limits, [k]: e.target.value === '' ? null : Number(e.target.value) },
              })
            }
          />
        ))}
      </div>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44 }}>
        <input
          type="checkbox"
          checked={p.isPublic}
          onChange={(e) => setP({ ...p, isPublic: e.target.checked })}
        />
        {t('admin.plans.public')}
      </label>
      <fieldset>
        <legend>{t('admin.plans.modules')}</legend>
        {cat.modules.map((m) => (
          <label key={m} style={{ display: 'inline-flex', gap: 6, marginRight: 16, minHeight: 32 }}>
            <input
              type="checkbox"
              checked={p.modules.includes(m)}
              onChange={() => toggle('modules', m)}
            />
            {m}
          </label>
        ))}
      </fieldset>
      <fieldset style={{ marginTop: 12 }}>
        <legend>{t('admin.plans.features')}</legend>
        {cat.features.map((f) => (
          <label key={f} style={{ display: 'inline-flex', gap: 6, marginRight: 16, minHeight: 32 }}>
            <input
              type="checkbox"
              checked={p.features.includes(f)}
              onChange={() => toggle('features', f)}
            />
            {f}
          </label>
        ))}
      </fieldset>
      <Button type="submit" style={{ marginTop: 16 }}>
        {t('common.save')}
      </Button>
    </form>
  );
}

function NewPlan({
  cat,
  onSave,
}: {
  cat: Catalogue;
  onSave: (key: string, body: unknown) => Promise<void>;
}) {
  const [key, setKey] = useState('');
  const blank = {
    name: '',
    description: '',
    modules: ['core', 'people'],
    features: [],
    limits: Object.fromEntries(cat.limitKeys.map((k) => [k, null])),
    minBilledStudents: 0,
    graceDays: 14,
    readOnlyDays: 30,
    isPublic: false,
    sort: 50,
  };
  return (
    <>
      <TextField
        label={t('admin.plans.key')}
        hint={t('admin.plans.key.hint')}
        value={key}
        onChange={(e) => setKey(e.target.value.toLowerCase())}
      />
      {/^[a-z][a-z0-9_]{1,39}$/.test(key) && (
        <PlanForm plan={blank} cat={cat} onSave={(body) => onSave(key, body)} />
      )}
    </>
  );
}

function AddonRow({
  addon,
  canEdit,
  onSave,
  onArchive,
}: {
  addon: Addon;
  canEdit: boolean;
  onSave: (body: unknown) => Promise<void>;
  onArchive: () => Promise<void>;
}) {
  const [edit, setEdit] = useState(false);
  const [m, setM] = useState(toMajor(addon.monthlyUsdMinor));
  const [a, setA] = useState(toMajor(addon.annualUsdMinor));
  const [o, setO] = useState(toMajor(addon.oneTimeUsdMinor));
  const [bad, setBad] = useState(false);
  const fmt = (v: string | null) => (v ? `$${toMajor(v)}` : '—');
  const save = () => {
    try {
      void onSave({
        name: addon.name,
        description: addon.description,
        kind: addon.kind,
        unitLabel: addon.unitLabel,
        monthlyUsdMinor: toMinor(m),
        annualUsdMinor: toMinor(a),
        oneTimeUsdMinor: toMinor(o),
        // Unchanged here; sent so the save keeps them.
        grants: addon.grants,
        plans: addon.plans,
      }).then(() => setEdit(false));
    } catch {
      setBad(true);
    }
  };
  return (
    <tr>
      <td>
        {addon.name}
        {addon.archived ? ` · ${t('admin.plans.archived')}` : ''}
        <br />
        <small>{addon.description}</small>
      </td>
      <td>{t(`admin.addons.kind.${addon.kind}` as MessageKey)}</td>
      <td>
        {edit ? (
          <div style={{ display: 'grid', gap: 4 }}>
            {bad && <span role="alert">{t('admin.plans.badPrice')}</span>}
            {addon.kind === 'recurring' ? (
              <>
                <input
                  aria-label={t('admin.addons.monthly')}
                  placeholder={t('admin.addons.monthly')}
                  value={m}
                  onChange={(e) => setM(e.target.value)}
                />
                <input
                  aria-label={t('admin.addons.annual')}
                  placeholder={t('admin.addons.annual')}
                  value={a}
                  onChange={(e) => setA(e.target.value)}
                />
              </>
            ) : (
              <input
                aria-label={t('admin.addons.oneTime')}
                placeholder={t('admin.addons.oneTime')}
                value={o}
                onChange={(e) => setO(e.target.value)}
              />
            )}
          </div>
        ) : addon.kind === 'recurring' ? (
          t('admin.addons.recurringPrice', {
            monthly: fmt(addon.monthlyUsdMinor),
            annual: fmt(addon.annualUsdMinor),
            unit: addon.unitLabel,
          })
        ) : (
          t('admin.addons.oneTimePrice', {
            price: fmt(addon.oneTimeUsdMinor),
            unit: addon.unitLabel,
          })
        )}
      </td>
      <td>
        {canEdit && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {edit ? (
              <Button onClick={save}>{t('common.save')}</Button>
            ) : (
              <Button variant="secondary" onClick={() => setEdit(true)}>
                {t('common.edit')}
              </Button>
            )}
            <Button variant="secondary" onClick={() => void onArchive()}>
              {addon.archived ? t('admin.plans.restore') : t('admin.plans.archive')}
            </Button>
          </div>
        )}
      </td>
    </tr>
  );
}
