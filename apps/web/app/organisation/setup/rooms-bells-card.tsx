'use client';

import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { WeekdayPicker, weekdayList } from '../../../components/weekday-picker';
import { branchOptions, type Structure, useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

type RoomKind = 'classroom' | 'lab' | 'hall' | 'other';
interface Room {
  id: string;
  branchId: string;
  name: string;
  code: string | null;
  kind: RoomKind;
  capacity: number | null;
  archived: boolean;
}
type PeriodKind = 'period' | 'break' | 'assembly';
interface Period {
  name: string;
  kind: PeriodKind;
  startsAt: string;
  endsAt: string;
  minutes?: number;
}
interface Schedule {
  id: string;
  branchId: string;
  name: string;
  days: number[];
  periods: Period[];
}

const ROOM_KINDS: RoomKind[] = ['classroom', 'lab', 'hall', 'other'];
const PERIOD_KINDS: PeriodKind[] = ['period', 'break', 'assembly'];

/** Rooms, bell schedules and their periods, per branch (ADR 0007 §3). */
export function RoomsBellsCard({
  tenant,
  structure,
  canManage,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  canManage: boolean;
}) {
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState(branches[0]?.value ?? '');
  const rooms = useResource<Room[]>(tenant, branchId ? `/v1/rooms?branchId=${branchId}` : null);
  const schedules = useResource<Schedule[]>(
    tenant,
    branchId ? `/v1/bell-schedules?branchId=${branchId}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [room, setRoom] = useState({
    name: '',
    code: '',
    kind: 'classroom' as RoomKind,
    capacity: '',
  });
  const [schedule, setSchedule] = useState({ name: '', days: [1, 2, 3, 4, 5] });
  const [editing, setEditing] = useState<Schedule | null>(null);

  if (!branches.length) return null;

  const addRoom = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/rooms', {
          method: 'POST',
          body: {
            branchId,
            name: room.name,
            code: room.code || null,
            kind: room.kind,
            capacity: room.capacity ? Number(room.capacity) : null,
          },
        }),
      t('setup.rooms.added', { name: room.name }),
      () => {
        setRoom({ ...room, name: '', code: '', capacity: '' });
        return rooms.reload();
      },
    );
  };
  const archiveRoom = (r: Room) =>
    run(
      () =>
        regionApi(tenant, `/v1/rooms/${r.id}`, {
          method: 'PATCH',
          body: { archived: !r.archived },
        }),
      undefined,
      rooms.reload,
    );
  const addSchedule = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/bell-schedules', {
          method: 'POST',
          body: { branchId, ...schedule },
        }),
      t('setup.bells.added', { name: schedule.name }),
      () => {
        setSchedule({ name: '', days: [1, 2, 3, 4, 5] });
        return schedules.reload();
      },
    );
  };
  const removeSchedule = (s: Schedule) => {
    if (!window.confirm(t('setup.bells.confirmDelete', { name: s.name }))) return;
    void run(
      () => regionApi(tenant, `/v1/bell-schedules/${s.id}`, { method: 'DELETE' }),
      t('setup.cal.removed', { name: s.name }),
      schedules.reload,
    );
  };

  return (
    <Card title={t('setup.rooms.title')}>
      {branches.length > 1 && (
        <SelectField
          label={t('setup.groups.branch')}
          value={branchId}
          options={branches}
          onChange={(e) => {
            setBranchId(e.target.value);
            setEditing(null);
          }}
        />
      )}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || rooms.error || schedules.error) && (
        <Alert tone="error">{error ?? rooms.error ?? schedules.error}</Alert>
      )}

      <h3>{t('setup.rooms.rooms')}</h3>
      {rooms.data?.length ? (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('setup.rooms.name')}</th>
              <th scope="col">{t('setup.rooms.kind')}</th>
              <th scope="col">{t('setup.groups.capacity')}</th>
              <th scope="col">
                <span className="eds-sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rooms.data.map((r) => (
              <tr key={r.id}>
                <td>
                  {r.name}
                  {r.code && ` (${r.code})`}
                  {r.archived && ` — ${t('common.archived')}`}
                </td>
                <td>{t(`setup.rooms.kind.${r.kind}`)}</td>
                <td>{r.capacity ?? '—'}</td>
                <td>
                  {canManage && (
                    <Button variant="secondary" onClick={() => void archiveRoom(r)}>
                      {r.archived ? t('setup.groups.restore') : t('setup.groups.archive')}
                      <span className="eds-sr-only"> {r.name}</span>
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{t('setup.rooms.none')}</p>
      )}
      {canManage && (
        <form onSubmit={addRoom} style={{ marginTop: 16 }}>
          <h4>{t('setup.rooms.add')}</h4>
          <div
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
            }}
          >
            <TextField
              label={t('setup.rooms.name')}
              value={room.name}
              onChange={(e) => setRoom({ ...room, name: e.target.value })}
              maxLength={80}
              required
            />
            <TextField
              label={t('setup.branches.code')}
              hint={t('common.optional')}
              value={room.code}
              onChange={(e) => setRoom({ ...room, code: e.target.value })}
              maxLength={20}
            />
            <SelectField
              label={t('setup.rooms.kind')}
              value={room.kind}
              options={ROOM_KINDS.map((k) => ({ value: k, label: t(`setup.rooms.kind.${k}`) }))}
              onChange={(e) => setRoom({ ...room, kind: e.target.value as RoomKind })}
            />
            <TextField
              label={t('setup.groups.capacity')}
              hint={t('common.optional')}
              type="number"
              min={1}
              max={10000}
              value={room.capacity}
              onChange={(e) => setRoom({ ...room, capacity: e.target.value })}
            />
          </div>
          <Button type="submit" disabled={busy}>
            {t('setup.rooms.add')}
          </Button>
        </form>
      )}

      <h3>{t('setup.bells.title')}</h3>
      {schedules.data?.length ? (
        schedules.data.map((s) => (
          <section key={s.id} aria-label={s.name} style={{ marginBottom: 16 }}>
            <h4 style={{ marginBottom: 4 }}>
              {s.name} <span style={{ fontWeight: 400 }}>· {weekdayList(s.days)}</span>
            </h4>
            {s.periods.length ? (
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('setup.bells.period')}</th>
                    <th scope="col">{t('setup.bells.time')}</th>
                    <th scope="col">{t('setup.bells.minutes')}</th>
                  </tr>
                </thead>
                <tbody>
                  {s.periods.map((p, i) => (
                    <tr key={i}>
                      <td>
                        {p.name}
                        {p.kind !== 'period' && ` (${t(`setup.bells.kind.${p.kind}`)})`}
                      </td>
                      <td>
                        {p.startsAt}–{p.endsAt}
                      </td>
                      <td>{p.minutes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>{t('setup.bells.noPeriods')}</p>
            )}
            {canManage && (
              <div style={{ display: 'flex', gap: 12, marginTop: 8 }}>
                <Button variant="secondary" onClick={() => setEditing(s)}>
                  {t('setup.bells.editPeriods')}
                  <span className="eds-sr-only"> {s.name}</span>
                </Button>
                <Button variant="danger" onClick={() => removeSchedule(s)}>
                  {t('common.delete')}
                  <span className="eds-sr-only"> {s.name}</span>
                </Button>
              </div>
            )}
          </section>
        ))
      ) : (
        <p>{t('setup.bells.none')}</p>
      )}
      {editing && (
        <PeriodsEditor
          key={editing.id}
          tenant={tenant}
          schedule={editing}
          onDone={() => {
            setEditing(null);
            return schedules.reload();
          }}
          onCancel={() => setEditing(null)}
        />
      )}
      {canManage && (
        <form onSubmit={addSchedule} style={{ marginTop: 16 }}>
          <h4>{t('setup.bells.add')}</h4>
          <TextField
            label={t('setup.bells.name')}
            hint={t('setup.bells.nameHint')}
            value={schedule.name}
            onChange={(e) => setSchedule({ ...schedule, name: e.target.value })}
            maxLength={80}
            required
          />
          <WeekdayPicker
            legend={t('setup.bells.days')}
            value={schedule.days}
            onChange={(days) => setSchedule({ ...schedule, days })}
          />
          <Button type="submit" disabled={busy || !schedule.days.length}>
            {t('setup.bells.add')}
          </Button>
        </form>
      )}
    </Card>
  );
}

function PeriodsEditor({
  tenant,
  schedule,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  schedule: Schedule;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [rows, setRows] = useState<Period[]>(
    schedule.periods.length
      ? schedule.periods.map(({ name, kind, startsAt, endsAt }) => ({
          name,
          kind,
          startsAt,
          endsAt,
        }))
      : [{ name: '1', kind: 'period', startsAt: '09:00', endsAt: '09:45' }],
  );
  const { error, busy, run } = useAction();
  const set = (i: number, patch: Partial<Period>) =>
    setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const addRow = () =>
    setRows((r) => {
      const last = r[r.length - 1];
      return [
        ...r,
        {
          name: String(r.filter((x) => x.kind === 'period').length + 1),
          kind: 'period',
          startsAt: last?.endsAt ?? '09:00',
          endsAt: '',
        },
      ];
    });
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/bell-schedules/${schedule.id}/periods`, {
          method: 'PUT',
          body: { periods: rows },
        }),
      undefined,
      onDone,
    );
  };
  return (
    <form onSubmit={save} style={{ marginTop: 16 }}>
      <h4>{t('setup.bells.periodsOf', { name: schedule.name })}</h4>
      {error && <Alert tone="error">{error}</Alert>}
      {rows.map((p, i) => (
        <fieldset
          key={i}
          style={{
            border: '1px solid var(--eds-color-border)',
            borderRadius: 8,
            padding: 12,
            marginBottom: 8,
          }}
        >
          <legend>{t('setup.bells.row', { n: i + 1 })}</legend>
          <div
            style={{
              display: 'grid',
              gap: 12,
              gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))',
            }}
          >
            <TextField
              label={t('setup.bells.period')}
              value={p.name}
              onChange={(e) => set(i, { name: e.target.value })}
              maxLength={60}
              required
            />
            <SelectField
              label={t('setup.rooms.kind')}
              value={p.kind}
              options={PERIOD_KINDS.map((k) => ({ value: k, label: t(`setup.bells.kind.${k}`) }))}
              onChange={(e) => set(i, { kind: e.target.value as PeriodKind })}
            />
            <TextField
              label={t('setup.bells.starts')}
              type="time"
              value={p.startsAt}
              onChange={(e) => set(i, { startsAt: e.target.value })}
              required
            />
            <TextField
              label={t('setup.bells.ends')}
              type="time"
              value={p.endsAt}
              onChange={(e) => set(i, { endsAt: e.target.value })}
              required
            />
          </div>
          <Button variant="secondary" onClick={() => setRows((r) => r.filter((_, j) => j !== i))}>
            {t('common.remove')}
            <span className="eds-sr-only"> {t('setup.bells.row', { n: i + 1 })}</span>
          </Button>
        </fieldset>
      ))}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
        <Button variant="secondary" onClick={addRow} disabled={rows.length >= 50}>
          {t('setup.bells.addRow')}
        </Button>
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
        <Button variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}
