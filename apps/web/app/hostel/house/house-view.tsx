'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { PersonPicker, type PersonHit } from '../../../components/person-picker';
import { toMinor } from '../../../lib/fees';
import { clock } from '../../../lib/hr';
import { money } from '../../../lib/money';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { TableRegion } from '../../hr/parts';
import { rollLabel, sessionLabel } from '../hostel-view';

interface House {
  hostel: { id: string; branchId: string; name: string; kind: string };
  rooms: {
    id: string;
    name: string;
    floor: string | null;
    feeMinor: number;
    archived: boolean;
    beds: {
      id: string;
      label: string;
      archived: boolean;
      occupant: { allocationId: string; studentId: string; name: string; since: string } | null;
    }[];
  }[];
}

interface Roll {
  date: string;
  session: 'morning' | 'night';
  takenAt: string | null;
  residents: {
    studentId: string;
    name: string;
    room: string;
    bed: string;
    status: string | null;
    note: string | null;
  }[];
}

interface Visitor {
  id: string;
  name: string;
  phone: string | null;
  purpose: string;
  studentName: string | null;
  checkedInAt: string;
  checkedOutAt: string | null;
}

const today = () => new Date().toLocaleDateString('en-CA');

/** One hostel: rooms and beds, allocation, roll call, visitors and billing. */
export function HouseView() {
  use(browser('Hostels belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, error: tenantError } = useTenant();
  const house = useResource<House>(tenant, id ? `/v1/hostel/hostels/${id}` : null);
  const [rollAt, setRollAt] = useState({ date: today(), session: 'night' });
  const roll = useResource<Roll>(
    tenant,
    id ? `/v1/hostel/hostels/${id}/roll?date=${rollAt.date}&session=${rollAt.session}` : null,
  );
  const visitors = useResource<{ visitors: Visitor[] }>(
    tenant,
    id ? `/v1/hostel/hostels/${id}/visitors` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [room, setRoom] = useState({ name: '', floor: '', fee: '', beds: '2' });
  const [alloc, setAlloc] = useState<{
    student: PersonHit | null;
    bedId: string;
    startsOn: string;
  }>({
    student: null,
    bedId: '',
    startsOn: today(),
  });
  const [marks, setMarks] = useState<Record<string, string>>({});
  const [visitor, setVisitor] = useState({
    name: '',
    phone: '',
    purpose: '',
    studentId: '',
    idProof: '',
  });
  const [bill, setBill] = useState({ periodLabel: '', dueOn: '' });
  const [billed, setBilled] = useState<string | null>(null);

  if (!tenant) return null;
  const d = house.data;
  const residents = roll.data?.residents ?? [];
  // Unchanged rows keep what the saved roll call says, else present.
  const markOf = (r: Roll['residents'][number]) => marks[r.studentId] ?? r.status ?? 'present';
  const currency = info?.tenant.currency ?? 'INR';
  const freeBeds = (d?.rooms ?? [])
    .filter((r) => !r.archived)
    .flatMap((r) =>
      r.beds
        .filter((b) => !b.archived && !b.occupant)
        .map((b) => ({ value: b.id, label: `${r.name} · ${b.label}` })),
    );

  const addRoom = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/hostel/hostels/${id}/rooms`, {
          method: 'POST',
          body: {
            name: room.name,
            floor: room.floor || null,
            feeMinor: room.fee ? (toMinor(room.fee) ?? 0) : 0,
            beds: Number(room.beds),
          },
        }),
      t('ho.roomAdded'),
      async () => {
        setRoom({ ...room, name: '' });
        await house.reload();
      },
    );
  };

  const allocate = (e: FormEvent) => {
    e.preventDefault();
    if (!alloc.student) return;
    void run(
      () =>
        regionApi(tenant, '/v1/hostel/allocations', {
          method: 'POST',
          body: {
            studentId: alloc.student!.id,
            bedId: alloc.bedId || freeBeds[0]?.value,
            startsOn: alloc.startsOn,
          },
        }),
      t('ho.allocated'),
      async () => {
        setAlloc({ ...alloc, student: null, bedId: '' });
        await Promise.all([house.reload(), roll.reload()]);
      },
    );
  };

  const vacate = (allocationId: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/hostel/allocations/${allocationId}/end`, {
          method: 'POST',
          body: { endsOn: today() },
        }),
      t('ho.vacated'),
      () => house.reload(),
    );

  const saveRoll = (e: FormEvent) => {
    e.preventDefault();
    if (!roll.data?.residents.length) return;
    void run(
      () =>
        regionApi<{ absent: number; alerts: number }>(tenant, `/v1/hostel/hostels/${id}/roll`, {
          method: 'PUT',
          body: {
            date: rollAt.date,
            session: rollAt.session,
            entries: roll.data!.residents.map((r) => ({
              studentId: r.studentId,
              status: markOf(r),
            })),
          },
        }),
      t('ho.rollSaved'),
      async () => {
        setMarks({});
        await roll.reload();
      },
    );
  };

  const checkIn = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/hostel/hostels/${id}/visitors`, {
          method: 'POST',
          body: {
            name: visitor.name,
            phone: visitor.phone || null,
            purpose: visitor.purpose,
            studentId: visitor.studentId || null,
            idProof: visitor.idProof || null,
          },
        }),
      t('ho.visitorIn'),
      async () => {
        setVisitor({ name: '', phone: '', purpose: '', studentId: '', idProof: '' });
        await visitors.reload();
      },
    );
  };

  const checkOut = (visitorId: string) =>
    void run(
      () => regionApi(tenant, `/v1/hostel/visitors/${visitorId}/checkout`, { method: 'POST' }),
      t('ho.visitorOut'),
      () => visitors.reload(),
    );

  const raiseBill = (e: FormEvent) => {
    e.preventDefault();
    void run(() =>
      regionApi<{ created: number; skipped: number; totalMinor: number }>(
        tenant,
        `/v1/hostel/hostels/${id}/bill`,
        {
          method: 'POST',
          body: bill,
        },
      ),
    ).then((out) => {
      if (out)
        setBilled(
          t('tr.billed', {
            created: out.created,
            skipped: out.skipped,
            total: money(out.totalMinor, currency),
          }),
        );
    });
  };

  return (
    <PageShell title={d?.hostel.name ?? t('ho.houseTitle')}>
      <p>
        <Link href="/hostel">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{d?.hostel.name ?? t('ho.houseTitle')}</h1>
      {(tenantError || house.error) && <Alert tone="error">{tenantError ?? house.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      <div aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {billed && <Alert tone="success">{billed}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      {d && (
        <Card title={t('ho.rooms')}>
          {d.rooms.length === 0 && <p>{t('ho.noRooms')}</p>}
          {d.rooms.length > 0 && (
            <TableRegion label={t('ho.rooms')}>
              <thead>
                <tr>
                  <th scope="col">{t('ho.room')}</th>
                  <th scope="col">{t('ho.bed')}</th>
                  <th scope="col">{t('ho.occupant')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {d.rooms.flatMap((r) =>
                  r.beds.map((b) => (
                    <tr key={b.id}>
                      <td>
                        {r.name}
                        {r.floor && ` · ${r.floor}`}
                        {r.archived && ` (${t('common.archived')})`}
                      </td>
                      <td>{b.label}</td>
                      <td>{b.occupant ? b.occupant.name : t('ho.free')}</td>
                      <td>
                        {b.occupant && (
                          <Button
                            variant="secondary"
                            disabled={busy}
                            onClick={() => vacate(b.occupant!.allocationId)}
                          >
                            {t('ho.vacate', { name: b.occupant.name })}
                          </Button>
                        )}
                      </td>
                    </tr>
                  )),
                )}
              </tbody>
            </TableRegion>
          )}
          <form onSubmit={addRoom} style={{ marginTop: 16 }}>
            <h3 style={{ fontSize: 17 }}>{t('ho.addRoom')}</h3>
            <TextField
              label={t('ho.room')}
              required
              value={room.name}
              onChange={(e) => setRoom({ ...room, name: e.target.value })}
            />
            <TextField
              label={t('ho.floor')}
              hint={t('common.optional')}
              value={room.floor}
              onChange={(e) => setRoom({ ...room, floor: e.target.value })}
            />
            <TextField
              label={t('ho.beds')}
              type="number"
              min={1}
              max={40}
              required
              value={room.beds}
              onChange={(e) => setRoom({ ...room, beds: e.target.value })}
            />
            <TextField
              label={t('ho.roomFee')}
              hint={t('tr.feeHint')}
              inputMode="decimal"
              value={room.fee}
              onChange={(e) => setRoom({ ...room, fee: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('ho.addRoom')}
            </Button>
          </form>
        </Card>
      )}

      {d && (
        <Card title={t('ho.allocate')}>
          {freeBeds.length === 0 ? (
            <p>{t('ho.noFreeBeds')}</p>
          ) : (
            <form onSubmit={allocate}>
              {alloc.student ? (
                <p>
                  {alloc.student.name}{' '}
                  <Button variant="secondary" onClick={() => setAlloc({ ...alloc, student: null })}>
                    {t('picker.change')}
                  </Button>
                </p>
              ) : (
                <PersonPicker
                  tenant={tenant}
                  label={t('tr.findStudent')}
                  branchId={d.hostel.branchId}
                  onPick={(p) => setAlloc({ ...alloc, student: p })}
                />
              )}
              <SelectField
                label={t('ho.bed')}
                options={freeBeds}
                value={alloc.bedId || freeBeds[0]!.value}
                onChange={(e) => setAlloc({ ...alloc, bedId: e.target.value })}
              />
              <TextField
                label={t('tr.startsOn')}
                type="date"
                required
                value={alloc.startsOn}
                onChange={(e) => setAlloc({ ...alloc, startsOn: e.target.value })}
              />
              <Button type="submit" disabled={busy || !alloc.student}>
                {t('ho.allocateButton')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {d && (
        <Card title={t('ho.roll')}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <TextField
              label={t('ho.date')}
              type="date"
              value={rollAt.date}
              onChange={(e) => {
                setMarks({});
                setRollAt({ ...rollAt, date: e.target.value });
              }}
              style={{ minWidth: 0, flex: '1 1 160px' }}
            />
            <SelectField
              label={t('ho.sessionLabel')}
              options={['morning', 'night'].map((s) => ({ value: s, label: sessionLabel(s) }))}
              value={rollAt.session}
              onChange={(e) => {
                setMarks({});
                setRollAt({ ...rollAt, session: e.target.value });
              }}
            />
          </div>
          {roll.data?.takenAt && <p>{t('ho.rollTaken', { time: clock(roll.data.takenAt) })}</p>}
          {residents.length === 0 ? (
            <p>{t('ho.noResidents')}</p>
          ) : (
            <form onSubmit={saveRoll}>
              {residents.map((r) => (
                <SelectField
                  key={r.studentId}
                  label={`${r.name} · ${r.room} ${r.bed}`}
                  options={['present', 'absent', 'leave'].map((s) => ({
                    value: s,
                    label: rollLabel(s),
                  }))}
                  value={markOf(r)}
                  onChange={(e) => setMarks({ ...marks, [r.studentId]: e.target.value })}
                />
              ))}
              <p>{t('ho.absentAlerts')}</p>
              <Button type="submit" disabled={busy}>
                {t('ho.saveRoll')}
              </Button>
            </form>
          )}
        </Card>
      )}

      {d && (
        <Card title={t('ho.visitors')}>
          {(visitors.data?.visitors.length ?? 0) > 0 && (
            <TableRegion label={t('ho.visitors')}>
              <thead>
                <tr>
                  <th scope="col">{t('ho.visitor')}</th>
                  <th scope="col">{t('ho.purpose')}</th>
                  <th scope="col">{t('ho.inOut')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {visitors.data!.visitors.map((v) => (
                  <tr key={v.id}>
                    <td>
                      {v.name}
                      {v.studentName && ` → ${v.studentName}`}
                    </td>
                    <td>{v.purpose}</td>
                    <td>
                      {clock(v.checkedInAt)}
                      {' – '}
                      {v.checkedOutAt ? clock(v.checkedOutAt) : t('ho.stillIn')}
                    </td>
                    <td>
                      {!v.checkedOutAt && (
                        <Button variant="secondary" disabled={busy} onClick={() => checkOut(v.id)}>
                          {t('ho.checkOut', { name: v.name })}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </TableRegion>
          )}
          <form onSubmit={checkIn} style={{ marginTop: 16 }}>
            <h3 style={{ fontSize: 17 }}>{t('ho.checkIn')}</h3>
            <TextField
              label={t('ho.visitorName')}
              required
              value={visitor.name}
              onChange={(e) => setVisitor({ ...visitor, name: e.target.value })}
            />
            <TextField
              label={t('ho.phone')}
              type="tel"
              hint={t('common.optional')}
              value={visitor.phone}
              onChange={(e) => setVisitor({ ...visitor, phone: e.target.value })}
            />
            <TextField
              label={t('ho.purpose')}
              required
              value={visitor.purpose}
              onChange={(e) => setVisitor({ ...visitor, purpose: e.target.value })}
            />
            <SelectField
              label={t('ho.visiting')}
              options={[
                { value: '', label: t('common.none') },
                ...residents.map((r) => ({ value: r.studentId, label: r.name })),
              ]}
              value={visitor.studentId}
              onChange={(e) => setVisitor({ ...visitor, studentId: e.target.value })}
            />
            <TextField
              label={t('ho.idProof')}
              hint={t('common.optional')}
              value={visitor.idProof}
              onChange={(e) => setVisitor({ ...visitor, idProof: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('ho.checkIn')}
            </Button>
          </form>
        </Card>
      )}

      {d && (
        <Card title={t('tr.bill')}>
          <p style={{ marginTop: 0 }}>{t('ho.billHelp')}</p>
          <form onSubmit={raiseBill}>
            <TextField
              label={t('tr.period')}
              hint={t('tr.periodHint')}
              required
              value={bill.periodLabel}
              onChange={(e) => setBill({ ...bill, periodLabel: e.target.value })}
            />
            <TextField
              label={t('tr.dueOn')}
              type="date"
              required
              value={bill.dueOn}
              onChange={(e) => setBill({ ...bill, dueOn: e.target.value })}
            />
            <Button type="submit" disabled={busy}>
              {t('tr.raiseInvoices')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
