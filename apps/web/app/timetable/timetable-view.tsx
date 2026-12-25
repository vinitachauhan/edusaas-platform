'use client';

import Link from 'next/link';
import { use, useMemo, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import type { Slot } from '../../lib/attendance';
import { describeError } from '../../lib/errors';
import { groupOptions, useResource, useStructure, WEEKDAYS, weekdayName } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Timetable {
  academicYearId: string;
  staffId: string | null;
  slots: Slot[];
}
interface Schedule {
  id: string;
  branchId: string;
  name: string;
  days: number[];
  periods: { id: string; name: string; kind: string; startsAt: string; endsAt: string }[];
}
interface StaffRow {
  id: string;
  fullName: string;
  branchId: string;
}
interface RoomRow {
  id: string;
  name: string;
  branchId: string;
  archived: boolean;
}
interface ClashView {
  reasons: ('teacher' | 'room' | 'group')[];
  slot?: Slot;
  a?: Slot;
  b?: Slot;
}

type Mode = 'mine' | 'group' | 'staff' | 'room';

const slotText = (s: Slot) =>
  t('timetable.slotText', {
    group: s.groupName,
    day: weekdayName(s.weekday, 'long'),
    period: s.periodName,
    time: `${s.startsAt}–${s.endsAt}`,
  });

/**
 * Class-, teacher- and room-wise timetables (ADR 0008 §1). People who build the
 * timetable add and remove lessons here; clashes are refused and listed.
 */
export function TimetableView() {
  use(browser('The timetable belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const canManage = can('timetable.manage');
  const allowed = !!info && can('timetable.view');
  const { structure } = useStructure(tenant, allowed);
  const [mode, setMode] = useState<Mode>('mine');
  const [pick, setPick] = useState('');
  const path = !allowed
    ? null
    : mode === 'mine'
      ? '/v1/timetable?mine=1'
      : pick
        ? `/v1/timetable?${mode === 'group' ? 'groupId' : mode === 'staff' ? 'staffId' : 'roomId'}=${pick}`
        : null;
  const data = useResource<Timetable>(tenant, path);
  const staff = useResource<StaffRow[]>(tenant, allowed && can('staff.view') ? '/v1/staff' : null);
  const rooms = useResource<RoomRow[]>(tenant, allowed ? '/v1/rooms' : null);
  const schedules = useResource<Schedule[]>(tenant, allowed ? '/v1/bell-schedules' : null);
  const clashes = useResource<{ clashes: ClashView[] }>(
    tenant,
    canManage ? '/v1/timetable/clashes' : null,
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [clashList, setClashList] = useState<ClashView[]>([]);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    groupId: '',
    weekday: '1',
    periodId: '',
    subjectId: '',
    staffId: '',
    roomId: '',
  });

  const slots = useMemo(() => data.data?.slots ?? [], [data.data]);
  // Rows: the distinct period times in this view, plus every period of the bell
  // schedules when building (so empty periods can be filled).
  const rows = useMemo(() => {
    const m = new Map<string, { startsAt: string; endsAt: string; name: string }>();
    for (const s of slots)
      m.set(`${s.startsAt}-${s.endsAt}`, {
        startsAt: s.startsAt,
        endsAt: s.endsAt,
        name: s.periodName,
      });
    return [...m.values()].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  }, [slots]);
  const days = useMemo(() => {
    const used = new Set(slots.map((s) => s.weekday));
    return WEEKDAYS.filter((d) => d <= 5 || used.has(d));
  }, [slots]);

  if (!tenant) return null;
  const group = structure?.groups.find((g) => g.id === form.groupId);
  const branchSchedules = (schedules.data ?? []).filter(
    (s) => !group || s.branchId === group.branchId,
  );
  const periodOptions = branchSchedules
    .filter((s) => s.days.includes(Number(form.weekday)))
    .flatMap((s) =>
      s.periods
        .filter((p) => p.kind === 'period')
        .map((p) => ({ value: p.id, label: `${s.name}: ${p.name} (${p.startsAt}–${p.endsAt})` })),
    );

  const describeClash = (c: ClashView) =>
    c.reasons.map((r) => t(`timetable.clash.${r}`)).join(', ');

  const add = async () => {
    setBusy(true);
    setClashList([]);
    try {
      await regionApi(tenant, '/v1/timetable/slots', {
        method: 'POST',
        body: {
          groupId: form.groupId,
          weekday: Number(form.weekday),
          periodId: form.periodId,
          subjectId: form.subjectId,
          staffId: form.staffId || null,
          roomId: form.roomId || null,
        },
      });
      setError(null);
      setNotice(t('timetable.added'));
      if (mode === 'group' && pick !== form.groupId) setPick(form.groupId);
      await Promise.all([data.reload(), clashes.reload()]);
    } catch (e) {
      setNotice(null);
      setError(describeError(e));
      if (e instanceof ApiError && e.code === 'clash')
        setClashList((e.details as { clashes: ClashView[] }).clashes);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (s: Slot) => {
    if (!window.confirm(t('timetable.removeConfirm', { lesson: slotText(s) }))) return;
    try {
      await regionApi(tenant, `/v1/timetable/slots/${s.id}`, { method: 'DELETE' });
      setNotice(t('timetable.removed'));
      setError(null);
      await Promise.all([data.reload(), clashes.reload()]);
    } catch (e) {
      setError(describeError(e));
    }
  };

  const pickOptions =
    mode === 'group'
      ? groupOptions(structure)
      : mode === 'staff'
        ? (staff.data ?? []).map((s) => ({ value: s.id, label: s.fullName }))
        : (rooms.data ?? [])
            .filter((r) => !r.archived)
            .map((r) => ({ value: r.id, label: r.name }));

  return (
    <PageShell title={t('timetable.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
        {can('substitutions.manage') && (
          <>
            {' · '}
            <Link href="/timetable/substitutions">{t('subs.title')}</Link>
          </>
        )}
      </p>
      <h1 style={{ fontSize: 26 }}>{t('timetable.title')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && (
        <Alert tone="error">
          {error}
          {clashList.length > 0 && (
            <ul>
              {clashList.map((c) => (
                <li key={c.slot?.id}>
                  {c.slot && slotText(c.slot)}: {describeClash(c)}
                  {c.slot?.staffName && ` (${c.slot.staffName})`}
                </li>
              ))}
            </ul>
          )}
        </Alert>
      )}

      {allowed && (
        <Card title={t('timetable.show')}>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <SelectField
              label={t('timetable.view')}
              value={mode}
              onChange={(e) => {
                setMode(e.target.value as Mode);
                setPick('');
              }}
              options={[
                { value: 'mine', label: t('timetable.mine') },
                { value: 'group', label: t('timetable.byGroup') },
                ...(can('staff.view') ? [{ value: 'staff', label: t('timetable.byTeacher') }] : []),
                { value: 'room', label: t('timetable.byRoom') },
              ]}
            />
            {mode !== 'mine' && (
              <SelectField
                label={t(`timetable.pick.${mode}`)}
                value={pick}
                onChange={(e) => setPick(e.target.value)}
                options={[{ value: '', label: t('common.choose') }, ...pickOptions]}
              />
            )}
          </div>
        </Card>
      )}

      {data.data && (
        <Card title={t('timetable.week')}>
          {!slots.length ? (
            <p>{t('timetable.empty')}</p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="eds-table">
                <caption className="eds-sr-only">{t('timetable.week')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('timetable.period')}</th>
                    {days.map((d) => (
                      <th key={d} scope="col">
                        {weekdayName(d, 'long')}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={`${r.startsAt}-${r.endsAt}`}>
                      <th scope="row">
                        {r.name}
                        <br />
                        <small>
                          {r.startsAt}–{r.endsAt}
                        </small>
                      </th>
                      {days.map((d) => {
                        const here = slots.filter(
                          (s) =>
                            s.weekday === d && s.startsAt === r.startsAt && s.endsAt === r.endsAt,
                        );
                        return (
                          <td key={d}>
                            {here.map((s) => (
                              <div key={s.id} style={{ marginBottom: 6 }}>
                                <strong>{s.subjectName}</strong>
                                <br />
                                {mode === 'group' ? (s.staffName ?? '—') : s.groupName}
                                {s.roomName && ` · ${s.roomName}`}
                                {canManage && (
                                  <>
                                    <br />
                                    <Button variant="secondary" onClick={() => void remove(s)}>
                                      {t('common.remove')}
                                      <span className="eds-sr-only"> {slotText(s)}</span>
                                    </Button>
                                  </>
                                )}
                              </div>
                            ))}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {canManage && structure && (
        <Card title={t('timetable.add')}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <SelectField
              label={t('timetable.group')}
              value={form.groupId}
              required
              onChange={(e) =>
                setForm({ ...form, groupId: e.target.value, periodId: '', roomId: '' })
              }
              options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
            />
            <SelectField
              label={t('timetable.day')}
              value={form.weekday}
              onChange={(e) => setForm({ ...form, weekday: e.target.value, periodId: '' })}
              options={WEEKDAYS.map((d) => ({ value: String(d), label: weekdayName(d, 'long') }))}
            />
            <SelectField
              label={t('timetable.period')}
              value={form.periodId}
              required
              hint={form.groupId && !periodOptions.length ? t('timetable.noPeriods') : undefined}
              onChange={(e) => setForm({ ...form, periodId: e.target.value })}
              options={[{ value: '', label: t('common.choose') }, ...periodOptions]}
            />
            <SelectField
              label={t('timetable.subject')}
              value={form.subjectId}
              required
              onChange={(e) => setForm({ ...form, subjectId: e.target.value })}
              options={[
                { value: '', label: t('common.choose') },
                ...structure.subjects.map((s) => ({ value: s.id, label: s.name })),
              ]}
            />
            <SelectField
              label={t('timetable.teacher')}
              value={form.staffId}
              onChange={(e) => setForm({ ...form, staffId: e.target.value })}
              options={[
                { value: '', label: t('common.notSet') },
                ...(staff.data ?? [])
                  .filter((s) => !group || s.branchId === group.branchId)
                  .map((s) => ({ value: s.id, label: s.fullName })),
              ]}
            />
            <SelectField
              label={t('timetable.room')}
              value={form.roomId}
              onChange={(e) => setForm({ ...form, roomId: e.target.value })}
              options={[
                { value: '', label: t('common.notSet') },
                ...(rooms.data ?? [])
                  .filter((r) => !r.archived && (!group || r.branchId === group.branchId))
                  .map((r) => ({ value: r.id, label: r.name })),
              ]}
            />
            <Button type="submit" disabled={busy}>
              {t('timetable.addButton')}
            </Button>
          </form>
        </Card>
      )}

      {canManage && clashes.data && (
        <Card title={t('timetable.clashes')}>
          {!clashes.data.clashes.length ? (
            <p>{t('timetable.noClashes')}</p>
          ) : (
            <ul>
              {clashes.data.clashes.map((c) => (
                <li key={`${c.a?.id}-${c.b?.id}`}>
                  {c.a && slotText(c.a)} ↔ {c.b && slotText(c.b)}: {describeClash(c)}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}
    </PageShell>
  );
}
