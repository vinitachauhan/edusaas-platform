'use client';

import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import {
  branchOptions,
  dateText,
  type Structure,
  useAction,
  useResource,
  weekdayName,
} from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

interface Term {
  id: string;
  name: string;
  startsOn: string;
  endsOn: string;
}
interface Holiday {
  id: string;
  branchId: string | null;
  name: string;
  kind: 'holiday' | 'vacation' | 'extra_working_day';
  startsOn: string;
  endsOn: string;
}
interface Day {
  date: string;
  working: boolean;
  reason: string | null;
}

/** Academic years and terms, holidays, and the resulting working days (ADR 0007 §2). */
export function CalendarCard({
  tenant,
  structure,
  canManage,
  onSaved,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  canManage: boolean;
  onSaved: () => unknown;
}) {
  const terms = structure.terminology;
  const years = structure.academicYears;
  const [yearId, setYearId] = useState(years.find((y) => y.isCurrent)?.id ?? years[0]?.id ?? '');
  const termList = useResource<Term[]>(
    tenant,
    yearId ? `/v1/academic-years/${yearId}/terms` : null,
  );
  const holidays = useResource<Holiday[]>(tenant, '/v1/holidays');
  const { notice, error, busy, run } = useAction();
  const [y, setY] = useState({ name: '', startsOn: '', endsOn: '' });
  const [tm, setTm] = useState({ name: '', startsOn: '', endsOn: '' });
  const [h, setH] = useState({ name: '', kind: 'holiday', startsOn: '', endsOn: '', branchId: '' });
  const branches = branchOptions(structure);
  const branchName = (id: string | null) =>
    id ? (structure.branches.find((b) => b.id === id)?.name ?? '') : t('setup.cal.allBranches');

  const addYear = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/academic-years', {
          method: 'POST',
          body: { ...y, isCurrent: years.length === 0 },
        }),
      t('setup.cal.yearAdded', { name: y.name }),
      async (r) => {
        setY({ name: '', startsOn: '', endsOn: '' });
        setYearId(r.id);
        await onSaved();
      },
    );
  };
  const makeCurrent = (id: string) =>
    run(
      () =>
        regionApi(tenant, `/v1/academic-years/${id}`, {
          method: 'PATCH',
          body: { isCurrent: true },
        }),
      t('setup.cal.madeCurrent'),
      onSaved,
    );
  const addTerm = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/terms', { method: 'POST', body: { ...tm, academicYearId: yearId } }),
      t('setup.cal.termAdded', { name: tm.name }),
      () => {
        setTm({ name: '', startsOn: '', endsOn: '' });
        return termList.reload();
      },
    );
  };
  const removeTerm = (x: Term) =>
    run(
      () => regionApi(tenant, `/v1/terms/${x.id}`, { method: 'DELETE' }),
      t('setup.cal.removed', { name: x.name }),
      termList.reload,
    );
  const addHoliday = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/holidays', {
          method: 'POST',
          body: {
            name: h.name,
            kind: h.kind,
            startsOn: h.startsOn,
            endsOn: h.endsOn || undefined,
            branchId: h.branchId || null,
          },
        }),
      t('setup.cal.holidayAdded', { name: h.name }),
      () => {
        setH({ ...h, name: '', startsOn: '', endsOn: '' });
        return holidays.reload();
      },
    );
  };
  const removeHoliday = (x: Holiday) =>
    run(
      () => regionApi(tenant, `/v1/holidays/${x.id}`, { method: 'DELETE' }),
      t('setup.cal.removed', { name: x.name }),
      holidays.reload,
    );

  const kindLabel = (k: Holiday['kind']) => t(`setup.cal.kind.${k}`);
  const yearWord = terms.academicYear.singular;
  const termWord = terms.term.singular;

  return (
    <Card title={t('setup.cal.title')}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || termList.error || holidays.error) && (
        <Alert tone="error">{error ?? termList.error ?? holidays.error}</Alert>
      )}

      <h3>{terms.academicYear.plural}</h3>
      {years.length ? (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('setup.cal.name')}</th>
              <th scope="col">{t('setup.cal.dates')}</th>
              <th scope="col">
                <span className="eds-sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {years.map((x) => (
              <tr key={x.id}>
                <td>
                  {x.name}
                  {x.isCurrent && <strong> · {t('setup.cal.current')}</strong>}
                </td>
                <td>
                  {dateText(x.startsOn)} – {dateText(x.endsOn)}
                </td>
                <td>
                  {canManage && !x.isCurrent && !x.closed && (
                    <Button variant="secondary" onClick={() => void makeCurrent(x.id)}>
                      {t('setup.cal.makeCurrent')}
                      <span className="eds-sr-only"> {x.name}</span>
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{t('setup.cal.noYears', { word: yearWord })}</p>
      )}
      {canManage && (
        <form onSubmit={addYear} style={{ marginTop: 16 }}>
          <h4>{t('setup.cal.addYear', { word: yearWord })}</h4>
          <TextField
            label={t('setup.cal.name')}
            hint={t('setup.cal.yearHint')}
            value={y.name}
            onChange={(e) => setY({ ...y, name: e.target.value })}
            maxLength={60}
            required
          />
          <DateRange value={y} onChange={(v) => setY({ ...y, ...v })} />
          <Button type="submit" disabled={busy}>
            {t('setup.cal.addYear', { word: yearWord })}
          </Button>
        </form>
      )}

      {years.length > 0 && (
        <>
          <h3>{terms.term.plural}</h3>
          <SelectField
            label={yearWord}
            value={yearId}
            options={years.map((x) => ({ value: x.id, label: x.name }))}
            onChange={(e) => setYearId(e.target.value)}
          />
          {termList.data?.length ? (
            <ul>
              {termList.data.map((x) => (
                <li key={x.id} style={{ margin: '6px 0' }}>
                  {x.name}: {dateText(x.startsOn)} – {dateText(x.endsOn)}{' '}
                  {canManage && (
                    <Button variant="secondary" onClick={() => void removeTerm(x)}>
                      {t('common.remove')}
                      <span className="eds-sr-only"> {x.name}</span>
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p>{t('setup.cal.noTerms', { word: terms.term.plural })}</p>
          )}
          {canManage && (
            <form onSubmit={addTerm}>
              <h4>{t('setup.cal.addTerm', { word: termWord })}</h4>
              <TextField
                label={t('setup.cal.name')}
                value={tm.name}
                onChange={(e) => setTm({ ...tm, name: e.target.value })}
                maxLength={60}
                required
              />
              <DateRange value={tm} onChange={(v) => setTm({ ...tm, ...v })} />
              <Button type="submit" disabled={busy}>
                {t('setup.cal.addTerm', { word: termWord })}
              </Button>
            </form>
          )}
        </>
      )}

      <h3>{t('setup.cal.holidays')}</h3>
      {holidays.data?.length ? (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('setup.cal.name')}</th>
              <th scope="col">{t('setup.cal.dates')}</th>
              <th scope="col">{t('setup.cal.kind')}</th>
              {!terms.lite && <th scope="col">{t('setup.groups.branch')}</th>}
              <th scope="col">
                <span className="eds-sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {holidays.data.map((x) => (
              <tr key={x.id}>
                <td>{x.name}</td>
                <td>
                  {dateText(x.startsOn)}
                  {x.endsOn !== x.startsOn && ` – ${dateText(x.endsOn)}`}
                </td>
                <td>{kindLabel(x.kind)}</td>
                {!terms.lite && <td>{branchName(x.branchId)}</td>}
                <td>
                  {canManage && (
                    <Button variant="secondary" onClick={() => void removeHoliday(x)}>
                      {t('common.remove')}
                      <span className="eds-sr-only"> {x.name}</span>
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{t('setup.cal.noHolidays')}</p>
      )}
      {canManage && (
        <form onSubmit={addHoliday} style={{ marginTop: 16 }}>
          <h4>{t('setup.cal.addHoliday')}</h4>
          <TextField
            label={t('setup.cal.name')}
            value={h.name}
            onChange={(e) => setH({ ...h, name: e.target.value })}
            maxLength={120}
            required
          />
          <SelectField
            label={t('setup.cal.kind')}
            value={h.kind}
            options={(['holiday', 'vacation', 'extra_working_day'] as const).map((k) => ({
              value: k,
              label: kindLabel(k),
            }))}
            onChange={(e) => setH({ ...h, kind: e.target.value })}
          />
          {!terms.lite && branches.length > 1 && (
            <SelectField
              label={t('setup.groups.branch')}
              value={h.branchId}
              options={[{ value: '', label: t('setup.cal.allBranches') }, ...branches]}
              onChange={(e) => setH({ ...h, branchId: e.target.value })}
            />
          )}
          <DateRange value={h} onChange={(v) => setH({ ...h, ...v })} endOptional />
          <Button type="submit" disabled={busy}>
            {t('setup.cal.addHoliday')}
          </Button>
        </form>
      )}

      {branches.length > 0 && <MonthView tenant={tenant} branches={branches} />}
    </Card>
  );
}

function DateRange({
  value,
  onChange,
  endOptional,
}: {
  value: { startsOn: string; endsOn: string };
  onChange: (v: { startsOn?: string; endsOn?: string }) => void;
  endOptional?: boolean;
}) {
  return (
    <div
      style={{
        display: 'grid',
        gap: 12,
        gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
      }}
    >
      <TextField
        label={t('setup.cal.startsOn')}
        type="date"
        value={value.startsOn}
        onChange={(e) => onChange({ startsOn: e.target.value })}
        required
      />
      <TextField
        label={t('setup.cal.endsOn')}
        hint={endOptional ? t('setup.cal.endsOnHint') : undefined}
        type="date"
        value={value.endsOn}
        min={value.startsOn || undefined}
        onChange={(e) => onChange({ endsOn: e.target.value })}
        required={!endOptional}
      />
    </div>
  );
}

const monthNow = () => new Date().toISOString().slice(0, 7);
const lastDay = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y!, m!, 0)).toISOString().slice(0, 10);
};

/** One month of working and non-working days for a branch, as a calendar table. */
function MonthView({
  tenant,
  branches,
}: {
  tenant: CurrentTenant;
  branches: { value: string; label: string }[];
}) {
  const [branchId, setBranchId] = useState(branches[0]!.value);
  const [month, setMonth] = useState(monthNow);
  const valid = /^\d{4}-\d{2}$/.test(month);
  const days = useResource<Day[]>(
    tenant,
    valid ? `/v1/calendar/days?branchId=${branchId}&from=${month}-01&to=${lastDay(month)}` : null,
  );
  const weeks: (Day | null)[][] = [];
  if (days.data?.length) {
    const first = new Date(`${days.data[0]!.date}T00:00:00Z`).getUTCDay() || 7;
    let week: (Day | null)[] = Array.from({ length: first - 1 }, () => null);
    for (const d of days.data) {
      week.push(d);
      if (week.length === 7) {
        weeks.push(week);
        week = [];
      }
    }
    if (week.length) weeks.push([...week, ...Array.from({ length: 7 - week.length }, () => null)]);
  }
  const reason = (d: Day) =>
    d.reason === 'weekly_off'
      ? t('setup.cal.weeklyOff')
      : (d.reason ?? (d.working ? t('setup.cal.working') : ''));
  const working = days.data?.filter((d) => d.working).length ?? 0;
  return (
    <section aria-labelledby="month-view">
      <h3 id="month-view">{t('setup.cal.workingDays')}</h3>
      <div
        style={{
          display: 'grid',
          gap: 12,
          gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
        }}
      >
        {branches.length > 1 && (
          <SelectField
            label={t('setup.groups.branch')}
            value={branchId}
            options={branches}
            onChange={(e) => setBranchId(e.target.value)}
          />
        )}
        <TextField
          label={t('setup.cal.month')}
          type="month"
          value={month}
          onChange={(e) => setMonth(e.target.value)}
        />
      </div>
      {days.error && <Alert tone="error">{days.error}</Alert>}
      {days.data && (
        <>
          <p>{t('setup.cal.workingCount', { n: working })}</p>
          <table className="eds-table" style={{ tableLayout: 'fixed' }}>
            <thead>
              <tr>
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <th key={d} scope="col">
                    <abbr title={weekdayName(d, 'long')}>{weekdayName(d)}</abbr>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {weeks.map((w, i) => (
                <tr key={i}>
                  {w.map((d, j) => (
                    <td
                      key={j}
                      style={
                        d && !d.working
                          ? {
                              background: 'var(--eds-color-surface-muted, #f1f3f5)',
                              color: 'var(--eds-color-text-muted)',
                            }
                          : undefined
                      }
                    >
                      {d && (
                        <>
                          <span style={{ fontWeight: 600 }}>{Number(d.date.slice(8))}</span>
                          <span className="eds-sr-only">
                            {' '}
                            {dateText(d.date)},{' '}
                            {d.working ? t('setup.cal.working') : t('setup.cal.closed')}
                          </span>
                          {d.reason && (
                            <span
                              aria-hidden={!d.working && d.reason === 'weekly_off'}
                              style={{ display: 'block', fontSize: 12 }}
                            >
                              {reason(d)}
                            </span>
                          )}
                        </>
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
