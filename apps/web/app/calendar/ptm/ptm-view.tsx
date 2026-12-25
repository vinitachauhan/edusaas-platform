'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { when } from '../../../lib/comms';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Slot {
  id: string;
  startsAt: string;
  endsAt: string;
  booked: boolean;
  mine: boolean;
  student: string | null;
  studentId: string | null;
}

interface PtmEvent {
  id: string;
  title: string;
  description: string | null;
  location: string | null;
  startsAt: string;
  endsAt: string;
  slotMinutes: number | null;
  cancelled: boolean;
  canManage: boolean;
  ptm: {
    teachers: { membershipId: string; name: string; slots: Slot[] }[];
    children: { id: string; name: string; teacherIds: string[] }[];
  } | null;
}

const time = (s: string) =>
  new Date(s).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });

/** A parent–teacher meeting (ADR 0011 §7): organisers add teachers, parents book a slot. */
export function PtmView() {
  use(browser('Meetings belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('notices.view');
  const ev = useResource<PtmEvent>(tenant, allowed && id ? `/v1/events/${id}` : null);
  const manage = !!ev.data?.canManage;
  const staff = useResource<
    { id: string; fullName: string; membershipId: string | null; status: string }[]
  >(tenant, manage && can('staff.view') ? '/v1/staff' : null);
  const [picked, setPicked] = useState<string[]>([]);
  const [child, setChild] = useState('');
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const children = ev.data?.ptm?.children ?? [];
  const childId = child || (children.length === 1 ? children[0]!.id : '');
  const teachersFor = (cid: string) => children.find((c) => c.id === cid)?.teacherIds ?? [];

  const book = (slotId: string) =>
    void run(
      () =>
        regionApi(tenant, `/v1/ptm-slots/${slotId}/book`, {
          method: 'POST',
          body: { studentId: childId },
        }),
      t('ptm.booked'),
      ev.reload,
    );
  const cancel = (slotId: string) =>
    void run(
      () => regionApi(tenant, `/v1/ptm-slots/${slotId}/cancel`, { method: 'POST' }),
      t('ptm.cancelled'),
      ev.reload,
    );
  const addTeachers = () =>
    void run(
      () =>
        regionApi<{ teachers: number; slotsPerTeacher: number }>(
          tenant,
          `/v1/events/${id}/ptm-teachers`,
          { method: 'POST', body: { membershipIds: picked } },
        ),
      undefined,
      async () => {
        setPicked([]);
        await ev.reload();
      },
    );
  const accounts = (staff.data ?? []).filter((s) => s.membershipId && s.status === 'active');

  return (
    <PageShell title={t('ptm.title')}>
      <p>
        <Link href="/calendar">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{ev.data?.title ?? t('ptm.title')}</h1>
      {(tenantError || ev.error) && <Alert tone="error">{tenantError ?? ev.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {ev.data && (
        <>
          <p>
            {when(ev.data.startsAt)} – {time(ev.data.endsAt)}
            {ev.data.location ? ` · ${ev.data.location}` : ''}
            {ev.data.slotMinutes ? ` · ${t('ptm.each', { minutes: ev.data.slotMinutes })}` : ''}
          </p>
          {ev.data.description && <p style={{ whiteSpace: 'pre-wrap' }}>{ev.data.description}</p>}
          {ev.data.cancelled && <Alert tone="warning">{t('ptm.eventCancelled')}</Alert>}
          {!ev.data.ptm && <p>{t('ptm.notPtm')}</p>}

          {manage && ev.data.ptm && (
            <Card title={t('ptm.addTeachers')}>
              {!can('staff.view') ? (
                <p>{t('ptm.needStaff')}</p>
              ) : (
                <>
                  <fieldset style={{ border: 0, padding: 0, maxHeight: 260, overflowY: 'auto' }}>
                    <legend style={{ fontWeight: 600 }}>{t('ptm.chooseTeachers')}</legend>
                    {accounts.map((s) => (
                      <label
                        key={s.id}
                        style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}
                      >
                        <input
                          type="checkbox"
                          checked={picked.includes(s.membershipId!)}
                          onChange={() =>
                            setPicked(
                              picked.includes(s.membershipId!)
                                ? picked.filter((x) => x !== s.membershipId)
                                : [...picked, s.membershipId!],
                            )
                          }
                        />
                        {s.fullName}
                      </label>
                    ))}
                  </fieldset>
                  <Button disabled={busy || !picked.length} onClick={addTeachers}>
                    {t('ptm.makeSlots')}
                  </Button>
                </>
              )}
            </Card>
          )}

          {children.length > 1 && (
            <SelectField
              label={t('ptm.forChild')}
              value={child}
              onChange={(e) => setChild(e.target.value)}
              options={[
                { value: '', label: t('common.choose') },
                ...children.map((c) => ({ value: c.id, label: c.name })),
              ]}
            />
          )}
          {ev.data.ptm && !ev.data.ptm.teachers.length && <p>{t('ptm.noTeachers')}</p>}
          {ev.data.ptm?.teachers.map((te) => {
            const bookable = !!childId && teachersFor(childId).includes(te.membershipId);
            const already = te.slots.some((s) => s.mine && s.studentId === childId);
            return (
              <Card key={te.membershipId} title={te.name}>
                <ul
                  style={{
                    listStyle: 'none',
                    padding: 0,
                    display: 'flex',
                    flexWrap: 'wrap',
                    gap: 8,
                  }}
                >
                  {te.slots.map((s) => (
                    <li
                      key={s.id}
                      style={{
                        border: '1px solid var(--eds-color-border)',
                        borderRadius: 6,
                        padding: 8,
                        minWidth: 120,
                      }}
                    >
                      <div>{time(s.startsAt)}</div>
                      {s.booked ? (
                        <>
                          <small>{s.student ?? t('ptm.taken')}</small>
                          {(s.mine || manage) && (
                            <div>
                              <Button
                                variant="secondary"
                                disabled={busy}
                                onClick={() => cancel(s.id)}
                              >
                                {t('ptm.cancel')}
                              </Button>
                            </div>
                          )}
                        </>
                      ) : bookable && !already && !ev.data!.cancelled ? (
                        <Button disabled={busy} onClick={() => book(s.id)}>
                          {t('ptm.book')}
                          <span className="eds-sr-only">
                            {' '}
                            {t('ptm.bookAt', { name: te.name, at: time(s.startsAt) })}
                          </span>
                        </Button>
                      ) : (
                        <small>{t('ptm.free')}</small>
                      )}
                    </li>
                  ))}
                </ul>
              </Card>
            );
          })}
        </>
      )}
    </PageShell>
  );
}
