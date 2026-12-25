'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { when } from '../../lib/comms';
import {
  branchOptions,
  downloadFile,
  groupOptions,
  useAction,
  useResource,
  useStructure,
  WEEKDAYS,
  weekdayName,
} from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

type Param = 'period' | 'groupId' | 'branchId';
const PERIODS = [
  'today',
  'yesterday',
  'last_7_days',
  'this_month',
  'last_month',
  'custom',
] as const;

interface ReportDef {
  key: string;
  title: string;
  description: string;
  params: Param[];
}

interface Table {
  title: string;
  subtitle: string;
  numeric: number[];
  header: string[];
  rows: (string | number | null)[][];
}

interface Schedule {
  id: string;
  title: string;
  format: string;
  frequency: 'daily' | 'weekly' | 'monthly';
  weekday: number | null;
  monthDay: number | null;
  hour: number;
  recipients: number;
  owner: string;
  mine: boolean;
  status: 'active' | 'paused';
  pausedReason: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  runs: {
    at: string;
    status: string;
    rows: number | null;
    recipients: number | null;
    error: string | null;
  }[];
}

/** Standard reports, downloads, and emailed schedules (ADR 0011 §12). */
export function ReportsView() {
  use(browser('Reports belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('reports.view');
  const cat = useResource<{ canSchedule: boolean; reports: ReportDef[] }>(
    tenant,
    allowed ? '/v1/reports' : null,
  );
  const { structure } = useStructure(tenant, allowed);
  const [key, setKey] = useState('');
  const def = cat.data?.reports.find((r) => r.key === key) ?? null;
  const [period, setPeriod] = useState<string>('this_month');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [groupId, setGroupId] = useState('');
  const [branchId, setBranchId] = useState('');
  const [table, setTable] = useState<Table | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const params = () => {
    const p: Record<string, string> = {};
    if (def?.params.includes('period')) {
      p.period = period;
      if (period === 'custom') Object.assign(p, from ? { from } : {}, to ? { to } : {});
    }
    if (def?.params.includes('groupId') && groupId) p.groupId = groupId;
    if (def?.params.includes('branchId') && branchId) p.branchId = branchId;
    return p;
  };
  const view = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<Table>(tenant, `/v1/reports/${key}?${new URLSearchParams(params()).toString()}`),
      undefined,
      setTable,
    );
  };
  const download = (format: 'pdf' | 'xlsx' | 'csv') =>
    void run(() =>
      downloadFile(
        tenant,
        `/v1/reports/${key}?${new URLSearchParams({ ...params(), format }).toString()}`,
        `${key}.${format}`,
      ),
    );

  return (
    <PageShell title={t('reports.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('reports.title')}</h1>
      {(tenantError || cat.error) && <Alert tone="error">{tenantError ?? cat.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {cat.data && !cat.data.reports.length && <p>{t('reports.noneAllowed')}</p>}
      {!!cat.data?.reports.length && (
        <Card title={t('reports.run')}>
          <form onSubmit={view}>
            <SelectField
              label={t('reports.report')}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                setTable(null);
              }}
              required
              options={[
                { value: '', label: t('common.choose') },
                ...cat.data.reports.map((r) => ({ value: r.key, label: r.title })),
              ]}
            />
            {def && <p>{def.description}</p>}
            {def && (
              <ParamFields
                def={def}
                structure={structure}
                values={{ period, from, to, groupId, branchId }}
                set={{ setPeriod, setFrom, setTo, setGroupId, setBranchId }}
                allowCustom
              />
            )}
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button type="submit" disabled={busy || !def}>
                {t('reports.view')}
              </Button>
              {(['pdf', 'xlsx', 'csv'] as const).map((f) => (
                <Button
                  key={f}
                  variant="secondary"
                  disabled={busy || !def}
                  onClick={() => download(f)}
                >
                  {t(`reports.${f}`)}
                </Button>
              ))}
            </div>
          </form>
        </Card>
      )}
      {table && (
        <section aria-labelledby="report-out">
          <h2 id="report-out" style={{ fontSize: 20 }}>
            {table.title}
          </h2>
          <p>{table.subtitle}</p>
          {!table.rows.length ? (
            <p>{t('reports.empty')}</p>
          ) : (
            <div
              role="region"
              aria-labelledby="report-out"
              tabIndex={0}
              style={{ overflowX: 'auto' }}
            >
              <table>
                <thead>
                  <tr>
                    {table.header.map((h, i) => (
                      <th
                        key={i}
                        scope="col"
                        style={{ textAlign: table.numeric.includes(i) ? 'right' : 'left' }}
                      >
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {table.rows.slice(0, 500).map((r, j) => (
                    <tr key={j}>
                      {r.map((c, i) => (
                        <td
                          key={i}
                          style={{ textAlign: table.numeric.includes(i) ? 'right' : 'left' }}
                        >
                          {c ?? ''}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {table.rows.length > 500 && (
                <p>{t('reports.truncated', { count: table.rows.length })}</p>
              )}
            </div>
          )}
        </section>
      )}
      {cat.data?.canSchedule && <Schedules reports={cat.data.reports} structure={structure} />}
    </PageShell>
  );
}

type Structure = ReturnType<typeof useStructure>['structure'];

function ParamFields({
  def,
  structure,
  values,
  set,
  allowCustom,
}: {
  def: ReportDef;
  structure: Structure;
  values: { period: string; from: string; to: string; groupId: string; branchId: string };
  set: {
    setPeriod: (v: string) => void;
    setFrom: (v: string) => void;
    setTo: (v: string) => void;
    setGroupId: (v: string) => void;
    setBranchId: (v: string) => void;
  };
  allowCustom: boolean;
}) {
  return (
    <>
      {def.params.includes('period') && (
        <SelectField
          label={t('reports.period')}
          value={values.period}
          onChange={(e) => set.setPeriod(e.target.value)}
          options={PERIODS.filter((p) => allowCustom || p !== 'custom').map((p) => ({
            value: p,
            label: t(`reports.period.${p}`),
          }))}
        />
      )}
      {def.params.includes('period') && values.period === 'custom' && (
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
          <TextField
            label={t('reports.from')}
            type="date"
            value={values.from}
            onChange={(e) => set.setFrom(e.target.value)}
            required
          />
          <TextField
            label={t('reports.to')}
            type="date"
            value={values.to}
            onChange={(e) => set.setTo(e.target.value)}
            required
          />
        </div>
      )}
      {def.params.includes('groupId') && (
        <SelectField
          label={t('reports.group')}
          value={values.groupId}
          onChange={(e) => set.setGroupId(e.target.value)}
          options={[{ value: '', label: t('reports.everyone') }, ...groupOptions(structure)]}
        />
      )}
      {def.params.includes('branchId') && (
        <SelectField
          label={t('ops.branch')}
          value={values.branchId}
          onChange={(e) => set.setBranchId(e.target.value)}
          options={[{ value: '', label: t('ops.allBranches') }, ...branchOptions(structure)]}
        />
      )}
    </>
  );
}

function Schedules({ reports, structure }: { reports: ReportDef[]; structure: Structure }) {
  const { tenant } = useTenant();
  const list = useResource<{ schedules: Schedule[] }>(tenant, '/v1/report-schedules');
  const [key, setKey] = useState('');
  const def = reports.find((r) => r.key === key) ?? null;
  const people = useResource<{ recipients: { membershipId: string; name: string }[] }>(
    tenant,
    key ? `/v1/report-schedules/recipients?reportKey=${key}` : null,
  );
  const [period, setPeriod] = useState('last_7_days');
  const [groupId, setGroupId] = useState('');
  const [branchId, setBranchId] = useState('');
  const [format, setFormat] = useState('pdf');
  const [frequency, setFrequency] = useState<'daily' | 'weekly' | 'monthly'>('weekly');
  const [weekday, setWeekday] = useState('1');
  const [monthDay, setMonthDay] = useState('1');
  const [hour, setHour] = useState('7');
  const [recipients, setRecipients] = useState<string[]>([]);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const create = (e: FormEvent) => {
    e.preventDefault();
    if (!def) return;
    const params: Record<string, string> = {};
    if (def.params.includes('period')) params.period = period;
    if (def.params.includes('groupId') && groupId) params.groupId = groupId;
    if (def.params.includes('branchId') && branchId) params.branchId = branchId;
    void run(
      () =>
        regionApi(tenant, '/v1/report-schedules', {
          method: 'POST',
          body: {
            reportKey: key,
            params,
            format,
            frequency,
            weekday: frequency === 'weekly' ? Number(weekday) : null,
            monthDay: frequency === 'monthly' ? Number(monthDay) : null,
            hour: Number(hour),
            recipients,
          },
        }),
      t('reports.scheduled'),
      async () => {
        setRecipients([]);
        await list.reload();
      },
    );
  };
  const act = (path: string, method: 'POST' | 'DELETE', body: unknown, done: string) =>
    void run(() => regionApi(tenant, path, { method, body }), done, list.reload);
  const cadence = (s: Schedule) =>
    s.frequency === 'daily'
      ? t('reports.dailyAt', { hour: s.hour })
      : s.frequency === 'weekly'
        ? t('reports.weeklyAt', { day: weekdayName(s.weekday ?? 1, 'long'), hour: s.hour })
        : t('reports.monthlyAt', { day: s.monthDay ?? 1, hour: s.hour });

  return (
    <>
      <h2 style={{ fontSize: 20 }}>{t('reports.schedules')}</h2>
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {(error || list.error) && <Alert tone="error">{error ?? list.error}</Alert>}
      {list.data && !list.data.schedules.length && <p>{t('reports.noSchedules')}</p>}
      <ul style={{ listStyle: 'none', padding: 0 }}>
        {list.data?.schedules.map((s) => (
          <li
            key={s.id}
            style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
          >
            <strong>{s.title}</strong> · {s.format.toUpperCase()} · {cadence(s)} ·{' '}
            {t('reports.toCount', { count: s.recipients })}
            {!s.mine && ` · ${t('reports.by', { name: s.owner })}`}
            <br />
            <small>
              {s.status === 'paused'
                ? t('reports.paused', { reason: s.pausedReason ?? '' })
                : s.nextRunAt && t('reports.next', { at: when(s.nextRunAt) })}
              {s.runs[0] &&
                ` · ${t('reports.lastRun', { at: when(s.runs[0].at), status: s.runs[0].status })}`}
              {s.runs[0]?.error && ` · ${s.runs[0].error}`}
            </small>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  act(`/v1/report-schedules/${s.id}/run`, 'POST', undefined, t('reports.sentNow'))
                }
              >
                {t('reports.runNow')}
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  act(
                    `/v1/report-schedules/${s.id}/status`,
                    'POST',
                    { status: s.status === 'active' ? 'paused' : 'active' },
                    s.status === 'active' ? t('reports.pausedDone') : t('reports.resumed'),
                  )
                }
              >
                {s.status === 'active' ? t('reports.pause') : t('reports.resume')}
              </Button>
              <Button
                variant="secondary"
                disabled={busy}
                onClick={() =>
                  act(`/v1/report-schedules/${s.id}`, 'DELETE', undefined, t('reports.deleted'))
                }
              >
                {t('common.delete')}
              </Button>
            </div>
          </li>
        ))}
      </ul>
      <Card title={t('reports.newSchedule')}>
        <form onSubmit={create}>
          <SelectField
            label={t('reports.report')}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setRecipients([]);
            }}
            required
            options={[
              { value: '', label: t('common.choose') },
              ...reports.map((r) => ({ value: r.key, label: r.title })),
            ]}
          />
          {def && (
            <ParamFields
              def={def}
              structure={structure}
              values={{ period, from: '', to: '', groupId, branchId }}
              set={{
                setPeriod,
                setFrom: () => undefined,
                setTo: () => undefined,
                setGroupId,
                setBranchId,
              }}
              allowCustom={false}
            />
          )}
          <SelectField
            label={t('reports.format')}
            value={format}
            onChange={(e) => setFormat(e.target.value)}
            options={['pdf', 'xlsx', 'csv'].map((f) => ({ value: f, label: f.toUpperCase() }))}
          />
          <SelectField
            label={t('reports.frequency')}
            value={frequency}
            onChange={(e) => setFrequency(e.target.value as 'daily')}
            options={(['daily', 'weekly', 'monthly'] as const).map((f) => ({
              value: f,
              label: t(`reports.freq.${f}`),
            }))}
          />
          {frequency === 'weekly' && (
            <SelectField
              label={t('reports.weekday')}
              value={weekday}
              onChange={(e) => setWeekday(e.target.value)}
              options={WEEKDAYS.map((d) => ({ value: String(d), label: weekdayName(d, 'long') }))}
            />
          )}
          {frequency === 'monthly' && (
            <TextField
              label={t('reports.monthDay')}
              type="number"
              min={1}
              max={28}
              value={monthDay}
              onChange={(e) => setMonthDay(e.target.value)}
              required
            />
          )}
          <TextField
            label={t('reports.hour')}
            hint={t('reports.hourHint')}
            type="number"
            min={0}
            max={23}
            value={hour}
            onChange={(e) => setHour(e.target.value)}
            required
          />
          {people.data && (
            <fieldset
              style={{ border: 0, padding: 0, marginBottom: 16, maxHeight: 240, overflowY: 'auto' }}
            >
              <legend style={{ fontWeight: 600 }}>{t('reports.recipients')}</legend>
              <p style={{ margin: '4px 0', fontSize: 14 }}>{t('reports.recipientsHint')}</p>
              {people.data.recipients.map((p) => (
                <label
                  key={p.membershipId}
                  style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}
                >
                  <input
                    type="checkbox"
                    checked={recipients.includes(p.membershipId)}
                    onChange={() =>
                      setRecipients(
                        recipients.includes(p.membershipId)
                          ? recipients.filter((x) => x !== p.membershipId)
                          : [...recipients, p.membershipId],
                      )
                    }
                  />
                  {p.name}
                </label>
              ))}
            </fieldset>
          )}
          <Button type="submit" disabled={busy || !def || !recipients.length}>
            {t('reports.schedule')}
          </Button>
        </form>
      </Card>
    </>
  );
}
