'use client';

import Link from 'next/link';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../../lib/api';
import { describeError } from '../../../lib/errors';
import { useStaff } from '../../../lib/staff';
import { CATEGORIES, categoryLabel } from '../desk-view';

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type Hours = Partial<Record<(typeof WEEKDAYS)[number], Array<[string, string]>>>;

interface Calendar {
  key: string;
  name: string;
  country: string | null;
  isCountryDefault: boolean;
  hours: Hours;
  holidays: Array<{ day: string; name: string }>;
}
interface Policy {
  id: string;
  name: string;
  planKey: string | null;
  country: string | null;
  tenantId: string | null;
  tenantName: string | null;
  calendarKey: string | null;
  channels: string[];
  firstResponseMinutes: number;
  p1ResponseMinutes: number;
  p1Always: boolean;
  resolutionMinutes: number | null;
}
interface Queue {
  key: string;
  name: string;
  tier: 'L1' | 'L2' | 'L3';
  description: string;
  categories: string[];
  active: boolean;
  sort: number;
}
interface Canned {
  id: string;
  title: string;
  body: string;
  queue_key: string | null;
  active: boolean;
}

const SETTINGS = [
  'auto_close_days',
  'reopen_days',
  'data_request_due_days',
  'deletion_cooloff_days',
  'export_retention_days',
  'deleted_export_retention_days',
] as const;

/** "09:00-13:00, 14:00-18:00" <-> [["09:00","13:00"],["14:00","18:00"]] */
const showHours = (h: Array<[string, string]> | undefined) =>
  (h ?? []).map(([a, b]) => `${a}-${b}`).join(', ');
const readHours = (s: string): Array<[string, string]> =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => x.split('-').map((y) => y.trim()) as [string, string]);

const minutesLabel = (m: number | null) => {
  if (m == null) return '—';
  if (m % 60 === 0) return t('admin.sla.hours', { count: m / 60 });
  return t('admin.sla.minutes', { count: m });
};

/** Support configuration (ADR 0006 §3–4): settings, SLA policies, calendars, queues, canned replies. */
export function SettingsView() {
  const { can } = useStaff();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const ok = (msg: string) => () => {
    setError(null);
    setNotice(msg);
  };
  const fail = (e: unknown) => {
    setNotice(null);
    setError(describeError(e));
  };
  const manageSla = can('sla.manage');
  const manageQueues = can('tickets.assign');

  return (
    <>
      <p>
        <Link href="/support">{t('admin.support.back')}</Link>
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <Settings editable={manageSla} ok={ok} fail={fail} />
      <Policies editable={manageSla} ok={ok} fail={fail} />
      <Calendars editable={manageSla} ok={ok} fail={fail} />
      {can('tickets.work', 'tickets.assign') && (
        <Queues editable={manageQueues} ok={ok} fail={fail} />
      )}
      {can('tickets.work', 'tickets.assign') && (
        <CannedReplies editable={manageQueues} ok={ok} fail={fail} />
      )}
      {manageQueues && (
        <Card title={t('admin.support.clock')}>
          <p style={{ marginTop: 0 }}>{t('admin.support.clock.hint')}</p>
          <Button
            variant="secondary"
            onClick={() =>
              cp<{ breached: unknown[]; autoClosed: number }>('/v1/support/clock/run', {
                method: 'POST',
              })
                .then((r) =>
                  ok(
                    t('admin.support.clock.done', {
                      breached: r.breached.length,
                      closed: r.autoClosed,
                    }),
                  )(),
                )
                .catch(fail)
            }
          >
            {t('admin.support.clock.run')}
          </Button>
        </Card>
      )}
    </>
  );
}

interface Section {
  editable: boolean;
  ok: (msg: string) => () => void;
  fail: (e: unknown) => void;
}

function Settings({ editable, ok, fail }: Section) {
  const [v, setV] = useState<Record<string, string>>({});
  useEffect(() => {
    cp<Record<string, number>>('/v1/support/settings')
      .then((r) => setV(Object.fromEntries(Object.entries(r).map(([k, x]) => [k, String(x)]))))
      .catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = (e: FormEvent) => {
    e.preventDefault();
    const body = Object.fromEntries(
      SETTINGS.filter((k) => v[k] !== undefined && v[k] !== '').map((k) => [k, Number(v[k])]),
    );
    cp('/v1/support/settings', { method: 'PUT', body })
      .then(ok(t('admin.saved')))
      .catch(fail);
  };
  return (
    <Card title={t('admin.support.settings.general')}>
      <form
        onSubmit={save}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: '0 16px',
        }}
      >
        {SETTINGS.map((k) => (
          <TextField
            key={k}
            label={t(`admin.support.setting.${k}` as MessageKey)}
            type="number"
            min={0}
            disabled={!editable}
            value={v[k] ?? ''}
            onChange={(e) => setV({ ...v, [k]: e.target.value })}
          />
        ))}
        {editable && (
          <div>
            <Button type="submit">{t('common.save')}</Button>
          </div>
        )}
      </form>
    </Card>
  );
}

const blankPolicy = {
  name: '',
  planKey: '',
  country: '',
  tenantId: '',
  calendarKey: '',
  channels: '',
  firstResponseMinutes: '480',
  p1ResponseMinutes: '60',
  p1Always: false,
  resolutionMinutes: '',
};

function Policies({ editable, ok, fail }: Section) {
  const [rows, setRows] = useState<Policy[] | null>(null);
  const [edit, setEdit] = useState<{ id: string | null; f: typeof blankPolicy } | null>(null);
  const load = useCallback(
    () => cp<Policy[]>('/v1/support/sla/policies').then(setRows).catch(fail),
    [fail],
  );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = (p: Policy | null) =>
    setEdit({
      id: p?.id ?? null,
      f: p
        ? {
            name: p.name,
            planKey: p.planKey ?? '',
            country: p.country ?? '',
            tenantId: p.tenantId ?? '',
            calendarKey: p.calendarKey ?? '',
            channels: p.channels.join(', '),
            firstResponseMinutes: String(p.firstResponseMinutes),
            p1ResponseMinutes: String(p.p1ResponseMinutes),
            p1Always: p.p1Always,
            resolutionMinutes: p.resolutionMinutes == null ? '' : String(p.resolutionMinutes),
          }
        : blankPolicy,
    });
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const f = edit.f;
    const body = {
      name: f.name,
      planKey: f.planKey.trim() || null,
      country: f.country.trim().toUpperCase() || null,
      tenantId: f.tenantId.trim() || null,
      calendarKey: f.calendarKey.trim() || null,
      channels: f.channels
        .split(',')
        .map((c) => c.trim())
        .filter(Boolean),
      firstResponseMinutes: Number(f.firstResponseMinutes),
      p1ResponseMinutes: Number(f.p1ResponseMinutes),
      p1Always: f.p1Always,
      resolutionMinutes: f.resolutionMinutes ? Number(f.resolutionMinutes) : null,
    };
    cp(edit.id ? `/v1/support/sla/policies/${edit.id}` : '/v1/support/sla/policies', {
      method: edit.id ? 'PUT' : 'POST',
      body,
    })
      .then(() => {
        setEdit(null);
        ok(t('admin.saved'))();
        return load();
      })
      .catch(fail);
  };
  const remove = (p: Policy) => {
    if (!window.confirm(t('admin.sla.deleteConfirm', { name: p.name }))) return;
    cp(`/v1/support/sla/policies/${p.id}`, { method: 'DELETE' })
      .then(() => {
        ok(t('admin.sla.deleted'))();
        return load();
      })
      .catch(fail);
  };
  const field = (k: Exclude<keyof typeof blankPolicy, 'p1Always'>) => ({
    value: edit?.f[k] ?? '',
    onChange: (e: { target: { value: string } }) =>
      edit && setEdit({ ...edit, f: { ...edit.f, [k]: e.target.value } }),
  });

  return (
    <Card title={t('admin.sla.policies')}>
      <p style={{ marginTop: 0 }}>{t('admin.sla.policies.hint')}</p>
      {rows && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.sla.name')}</th>
              <th scope="col">{t('admin.sla.scope')}</th>
              <th scope="col">{t('admin.sla.firstResponse')}</th>
              <th scope="col">{t('admin.sla.p1')}</th>
              <th scope="col">{t('admin.sla.resolution')}</th>
              <th scope="col">{t('admin.sla.calendar')}</th>
              {editable && <th scope="col">{t('common.actions')}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.name}</td>
                <td>
                  {[p.tenantName ?? p.tenantId, p.planKey, p.country].filter(Boolean).join(' · ') ||
                    t('admin.sla.default')}
                  {p.channels.length > 0 && ` (${p.channels.join(', ')})`}
                </td>
                <td>{minutesLabel(p.firstResponseMinutes)}</td>
                <td>
                  {minutesLabel(p.p1ResponseMinutes)}
                  {p.p1Always ? ` · ${t('admin.sla.always')}` : ''}
                </td>
                <td>{minutesLabel(p.resolutionMinutes)}</td>
                <td>{p.calendarKey ?? t('admin.sla.calendarAuto')}</td>
                {editable && (
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <Button variant="secondary" onClick={() => open(p)}>
                      {t('common.edit')}
                    </Button>{' '}
                    {(p.planKey || p.country || p.tenantId) && (
                      <Button variant="danger" onClick={() => remove(p)}>
                        {t('common.delete')}
                      </Button>
                    )}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editable && !edit && (
        <Button variant="secondary" onClick={() => open(null)}>
          {t('admin.sla.add')}
        </Button>
      )}
      {edit && (
        <form
          onSubmit={save}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '0 16px',
            marginTop: 16,
          }}
        >
          <TextField label={t('admin.sla.name')} required maxLength={100} {...field('name')} />
          <TextField
            label={t('admin.sla.planKey')}
            hint={t('admin.sla.blankAny')}
            {...field('planKey')}
          />
          <TextField
            label={t('admin.sla.country')}
            hint={t('admin.sla.blankAny')}
            maxLength={2}
            {...field('country')}
          />
          <TextField
            label={t('admin.support.tenantId')}
            hint={t('admin.sla.blankAny')}
            {...field('tenantId')}
          />
          <TextField
            label={t('admin.sla.calendar')}
            hint={t('admin.sla.calendar.hint')}
            {...field('calendarKey')}
          />
          <TextField
            label={t('admin.sla.channels')}
            hint={t('admin.sla.channels.hint')}
            {...field('channels')}
          />
          <TextField
            label={t('admin.sla.firstResponseMinutes')}
            type="number"
            min={1}
            required
            {...field('firstResponseMinutes')}
          />
          <TextField
            label={t('admin.sla.p1Minutes')}
            type="number"
            min={1}
            required
            {...field('p1ResponseMinutes')}
          />
          <TextField
            label={t('admin.sla.resolutionMinutes')}
            type="number"
            min={1}
            hint={t('admin.sla.blankNone')}
            {...field('resolutionMinutes')}
          />
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={edit.f.p1Always}
              onChange={(e) => setEdit({ ...edit, f: { ...edit.f, p1Always: e.target.checked } })}
            />
            {t('admin.sla.p1Always')}
          </label>
          <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8 }}>
            <Button type="submit">{t('common.save')}</Button>
            <Button variant="secondary" onClick={() => setEdit(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function Calendars({ editable, ok, fail }: Section) {
  const [rows, setRows] = useState<Calendar[] | null>(null);
  const [edit, setEdit] = useState<{
    key: string;
    isNew: boolean;
    name: string;
    country: string;
    isCountryDefault: boolean;
    hours: Record<string, string>;
  } | null>(null);
  const [holiday, setHoliday] = useState<Record<string, { day: string; name: string }>>({});
  const load = useCallback(
    () => cp<Calendar[]>('/v1/support/sla/calendars').then(setRows).catch(fail),
    [fail],
  );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = (c: Calendar | null) =>
    setEdit({
      key: c?.key ?? '',
      isNew: !c,
      name: c?.name ?? '',
      country: c?.country ?? '',
      isCountryDefault: c?.isCountryDefault ?? false,
      hours: Object.fromEntries(
        WEEKDAYS.map((d) => [
          d,
          showHours(c?.hours[d] ?? (['sat', 'sun'].includes(d) ? [] : [['09:00', '18:00']])),
        ]),
      ),
    });
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const hours = Object.fromEntries(WEEKDAYS.map((d) => [d, readHours(edit.hours[d] ?? '')]));
    cp(`/v1/support/sla/calendars/${encodeURIComponent(edit.key.trim())}`, {
      method: 'PUT',
      body: {
        name: edit.name,
        country: edit.country.trim().toUpperCase() || null,
        isCountryDefault: edit.isCountryDefault,
        hours,
      },
    })
      .then(() => {
        setEdit(null);
        ok(t('admin.saved'))();
        return load();
      })
      .catch(fail);
  };
  const addHoliday = (key: string) => (e: FormEvent) => {
    e.preventDefault();
    const h = holiday[key];
    if (!h) return;
    cp(`/v1/support/sla/calendars/${key}/holidays`, { body: h })
      .then(() => {
        setHoliday({ ...holiday, [key]: { day: '', name: '' } });
        ok(t('admin.sla.holidayAdded'))();
        return load();
      })
      .catch(fail);
  };
  const removeHoliday = (key: string, day: string) =>
    cp(`/v1/support/sla/calendars/${key}/holidays/${day}`, { method: 'DELETE' })
      .then(load)
      .catch(fail);

  return (
    <Card title={t('admin.sla.calendars')}>
      <p style={{ marginTop: 0 }}>{t('admin.sla.calendars.hint')}</p>
      {rows?.map((c) => (
        <section
          key={c.key}
          style={{ borderTop: '1px solid var(--eds-color-border)', paddingTop: 12, marginTop: 12 }}
        >
          <h3 style={{ fontSize: 16, margin: '0 0 8px' }}>
            {c.name} <code>{c.key}</code> {c.country && `· ${c.country}`}{' '}
            {c.isCountryDefault && `· ${t('admin.sla.countryDefault')}`}
          </h3>
          <p style={{ margin: '0 0 8px' }}>
            {WEEKDAYS.map(
              (d) =>
                `${t(`admin.sla.day.${d}` as MessageKey)} ${showHours(c.hours[d]) || t('admin.sla.closed')}`,
            ).join(' · ')}
          </p>
          <details>
            <summary>{t('admin.sla.holidays', { count: c.holidays.length })}</summary>
            <ul style={{ paddingLeft: 20 }}>
              {c.holidays.map((h) => (
                <li key={h.day}>
                  {h.day} · {h.name}{' '}
                  {editable && (
                    <Button
                      variant="secondary"
                      onClick={() => void removeHoliday(c.key, h.day)}
                      aria-label={t('admin.sla.removeHoliday', { day: h.day })}
                    >
                      {t('common.remove')}
                    </Button>
                  )}
                </li>
              ))}
            </ul>
            {editable && (
              <form
                onSubmit={addHoliday(c.key)}
                style={{ display: 'flex', gap: 16, alignItems: 'end', flexWrap: 'wrap' }}
              >
                <TextField
                  label={t('admin.sla.holidayDay')}
                  type="date"
                  required
                  value={holiday[c.key]?.day ?? ''}
                  onChange={(e) =>
                    setHoliday({
                      ...holiday,
                      [c.key]: { name: holiday[c.key]?.name ?? '', day: e.target.value },
                    })
                  }
                />
                <TextField
                  label={t('admin.sla.holidayName')}
                  required
                  maxLength={100}
                  value={holiday[c.key]?.name ?? ''}
                  onChange={(e) =>
                    setHoliday({
                      ...holiday,
                      [c.key]: { day: holiday[c.key]?.day ?? '', name: e.target.value },
                    })
                  }
                />
                <div style={{ marginBottom: 16 }}>
                  <Button type="submit">{t('admin.sla.addHoliday')}</Button>
                </div>
              </form>
            )}
          </details>
          {editable && (
            <Button variant="secondary" onClick={() => open(c)}>
              {t('admin.sla.editHours')}
            </Button>
          )}
        </section>
      ))}
      {editable && !edit && (
        <p>
          <Button variant="secondary" onClick={() => open(null)}>
            {t('admin.sla.addCalendar')}
          </Button>
        </p>
      )}
      {edit && (
        <form onSubmit={save} style={{ marginTop: 16 }}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '0 16px',
            }}
          >
            <TextField
              label={t('admin.sla.key')}
              required
              disabled={!edit.isNew}
              pattern="[a-z][a-z0-9_]{1,39}"
              value={edit.key}
              onChange={(e) => setEdit({ ...edit, key: e.target.value })}
            />
            <TextField
              label={t('admin.sla.name')}
              required
              value={edit.name}
              onChange={(e) => setEdit({ ...edit, name: e.target.value })}
            />
            <TextField
              label={t('admin.sla.country')}
              maxLength={2}
              value={edit.country}
              onChange={(e) => setEdit({ ...edit, country: e.target.value })}
            />
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
              <input
                type="checkbox"
                checked={edit.isCountryDefault}
                onChange={(e) => setEdit({ ...edit, isCountryDefault: e.target.checked })}
              />
              {t('admin.sla.countryDefault')}
            </label>
          </div>
          <p>{t('admin.sla.hours.hint')}</p>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
              gap: '0 16px',
            }}
          >
            {WEEKDAYS.map((d) => (
              <TextField
                key={d}
                label={t(`admin.sla.day.${d}` as MessageKey)}
                placeholder="09:00-18:00"
                value={edit.hours[d] ?? ''}
                onChange={(e) =>
                  setEdit({ ...edit, hours: { ...edit.hours, [d]: e.target.value } })
                }
              />
            ))}
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button type="submit">{t('common.save')}</Button>
            <Button variant="secondary" onClick={() => setEdit(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function Queues({ editable, ok, fail }: Section) {
  const [rows, setRows] = useState<Queue[] | null>(null);
  const [edit, setEdit] = useState<(Queue & { isNew: boolean }) | null>(null);
  useEffect(() => {
    cp<{ queues: Queue[] }>('/v1/support/meta')
      .then((m) => setRows(m.queues))
      .catch(fail);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const { key, isNew: _n, ...body } = edit;
    cp<Queue[]>(`/v1/support/queues/${encodeURIComponent(key)}`, { method: 'PUT', body })
      .then((r) => {
        setRows(r);
        setEdit(null);
        ok(t('admin.saved'))();
      })
      .catch(fail);
  };
  return (
    <Card title={t('admin.support.queues')}>
      {rows && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.sla.name')}</th>
              <th scope="col">{t('admin.support.tier')}</th>
              <th scope="col">{t('admin.support.categories')}</th>
              <th scope="col">{t('admin.support.active')}</th>
              {editable && <th scope="col">{t('common.actions')}</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((q) => (
              <tr key={q.key}>
                <td>
                  {q.name} <code>{q.key}</code>
                  {q.description && (
                    <>
                      <br />
                      <small>{q.description}</small>
                    </>
                  )}
                </td>
                <td>{q.tier}</td>
                <td>{q.categories.map(categoryLabel).join(', ') || '—'}</td>
                <td>{q.active ? t('common.yes') : t('common.no')}</td>
                {editable && (
                  <td>
                    <Button variant="secondary" onClick={() => setEdit({ ...q, isNew: false })}>
                      {t('common.edit')}
                    </Button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {editable && !edit && (
        <Button
          variant="secondary"
          onClick={() =>
            setEdit({
              key: '',
              name: '',
              tier: 'L1',
              description: '',
              categories: [],
              active: true,
              sort: (rows?.length ?? 0) * 10,
              isNew: true,
            })
          }
        >
          {t('admin.support.addQueue')}
        </Button>
      )}
      {edit && (
        <form
          onSubmit={save}
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
            gap: '0 16px',
            marginTop: 16,
          }}
        >
          <TextField
            label={t('admin.sla.key')}
            required
            disabled={!edit.isNew}
            pattern="[a-z][a-z0-9_]{1,39}"
            value={edit.key}
            onChange={(e) => setEdit({ ...edit, key: e.target.value })}
          />
          <TextField
            label={t('admin.sla.name')}
            required
            maxLength={100}
            value={edit.name}
            onChange={(e) => setEdit({ ...edit, name: e.target.value })}
          />
          <SelectField
            label={t('admin.support.tier')}
            value={edit.tier}
            onChange={(e) => setEdit({ ...edit, tier: e.target.value as Queue['tier'] })}
            options={['L1', 'L2', 'L3'].map((x) => ({ value: x, label: x }))}
          />
          <TextField
            label={t('admin.support.sort')}
            type="number"
            min={0}
            max={1000}
            value={String(edit.sort)}
            onChange={(e) => setEdit({ ...edit, sort: Number(e.target.value) })}
          />
          <TextField
            label={t('admin.support.description')}
            maxLength={500}
            value={edit.description}
            onChange={(e) => setEdit({ ...edit, description: e.target.value })}
          />
          <fieldset style={{ gridColumn: '1 / -1', border: 'none', padding: 0, marginBottom: 16 }}>
            <legend>{t('admin.support.categories.hint')}</legend>
            {CATEGORIES.map((c) => (
              <label key={c} style={{ marginRight: 16 }}>
                <input
                  type="checkbox"
                  checked={edit.categories.includes(c)}
                  onChange={(e) =>
                    setEdit({
                      ...edit,
                      categories: e.target.checked
                        ? [...edit.categories, c]
                        : edit.categories.filter((x) => x !== c),
                    })
                  }
                />{' '}
                {categoryLabel(c)}
              </label>
            ))}
          </fieldset>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={edit.active}
              onChange={(e) => setEdit({ ...edit, active: e.target.checked })}
            />
            {t('admin.support.active')}
          </label>
          <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8 }}>
            <Button type="submit">{t('common.save')}</Button>
            <Button variant="secondary" onClick={() => setEdit(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function CannedReplies({ editable, ok, fail }: Section) {
  const [rows, setRows] = useState<Canned[] | null>(null);
  const [edit, setEdit] = useState<{
    id: string | null;
    title: string;
    body: string;
    queueKey: string;
    active: boolean;
  } | null>(null);
  const load = useCallback(
    () => cp<Canned[]>('/v1/support/canned?all=true').then(setRows).catch(fail),
    [fail],
  );
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    const body = {
      title: edit.title,
      body: edit.body,
      queueKey: edit.queueKey.trim() || null,
      active: edit.active,
    };
    cp(edit.id ? `/v1/support/canned/${edit.id}` : '/v1/support/canned', {
      method: edit.id ? 'PUT' : 'POST',
      body,
    })
      .then(() => {
        setEdit(null);
        ok(t('admin.saved'))();
        return load();
      })
      .catch(fail);
  };
  return (
    <Card title={t('admin.support.cannedReplies')}>
      <p style={{ marginTop: 0 }}>{t('admin.support.canned.hint')}</p>
      <ul style={{ paddingLeft: 20 }}>
        {rows?.map((c) => (
          <li key={c.id}>
            <strong>{c.title}</strong> {c.queue_key && <code>{c.queue_key}</code>}{' '}
            {!c.active && `(${t('admin.support.inactive')})`}{' '}
            {editable && (
              <Button
                variant="secondary"
                onClick={() =>
                  setEdit({
                    id: c.id,
                    title: c.title,
                    body: c.body,
                    queueKey: c.queue_key ?? '',
                    active: c.active,
                  })
                }
              >
                {t('common.edit')}
              </Button>
            )}
          </li>
        ))}
      </ul>
      {editable && !edit && (
        <Button
          variant="secondary"
          onClick={() => setEdit({ id: null, title: '', body: '', queueKey: '', active: true })}
        >
          {t('admin.support.addCanned')}
        </Button>
      )}
      {edit && (
        <form onSubmit={save}>
          <TextField
            label={t('admin.support.cannedTitle')}
            required
            maxLength={100}
            value={edit.title}
            onChange={(e) => setEdit({ ...edit, title: e.target.value })}
          />
          <TextField
            label={t('admin.support.queue')}
            hint={t('admin.sla.blankAny')}
            value={edit.queueKey}
            onChange={(e) => setEdit({ ...edit, queueKey: e.target.value })}
          />
          <label style={{ display: 'block', marginBottom: 16 }}>
            {t('admin.support.body')}
            <textarea
              required
              rows={6}
              maxLength={10000}
              value={edit.body}
              onChange={(e) => setEdit({ ...edit, body: e.target.value })}
              style={{ display: 'block', width: '100%' }}
            />
          </label>
          <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
            <input
              type="checkbox"
              checked={edit.active}
              onChange={(e) => setEdit({ ...edit, active: e.target.checked })}
            />
            {t('admin.support.active')}
          </label>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button type="submit">{t('common.save')}</Button>
            <Button variant="secondary" onClick={() => setEdit(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
