'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import {
  type Audience,
  AUDIENCES,
  audienceLabel,
  fromLocalInput,
  placeFrom,
  placeOptions,
  toLocalInput,
} from '../../lib/comms';
import { useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

type Kind = 'event' | 'exam' | 'ptm' | 'holiday' | 'other';
const KINDS: Kind[] = ['event', 'exam', 'ptm', 'holiday', 'other'];

interface CalEvent {
  id: string;
  kind: Kind;
  title: string;
  description: string | null;
  location: string | null;
  place: string | null;
  startsAt: string;
  endsAt: string;
  allDay: boolean;
  canManage: boolean;
}

interface Month {
  timezone: string;
  events: CalEvent[];
  holidays: { id: string; name: string; kind: string; from: string; to: string }[];
  exams: {
    id: string;
    title: string;
    subject: string;
    date: string;
    start: string | null;
    end: string | null;
  }[];
  canCreate: boolean;
}

const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayOf = (s: string) => iso(new Date(s));

/** The event calendar (ADR 0011 §7): events, holidays and exam papers, a month at a time. */
export function CalendarView() {
  use(browser('The calendar belongs to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('notices.view');
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const first = iso(month);
  const last = iso(new Date(month.getFullYear(), month.getMonth() + 1, 0));
  const data = useResource<Month>(tenant, allowed ? `/v1/events?from=${first}&to=${last}` : null);
  const canCreate = !!data.data?.canCreate;
  const { structure } = useStructure(tenant, canCreate);
  const [kind, setKind] = useState<Kind>('event');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [location, setLocation] = useState('');
  const [place, setPlace] = useState('');
  const [audience, setAudience] = useState<Audience[]>(['staff', 'students', 'parents']);
  const [startsAt, setStartsAt] = useState(() => toLocalInput(new Date(Date.now() + 86_400_000)));
  const [endsAt, setEndsAt] = useState(() =>
    toLocalInput(new Date(Date.now() + 86_400_000 + 3_600_000)),
  );
  const [allDay, setAllDay] = useState(false);
  const [slotMinutes, setSlotMinutes] = useState('10');
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const days: string[] = [];
  for (let d = new Date(month); d.getMonth() === month.getMonth(); d.setDate(d.getDate() + 1))
    days.push(iso(d));
  const on = (day: string) => {
    const items: { key: string; text: string; href?: string }[] = [];
    for (const h of data.data?.holidays ?? [])
      if (h.from <= day && h.to >= day)
        items.push({ key: `h${h.id}`, text: `${t('calendar.holiday')}: ${h.name}` });
    for (const e of data.data?.events ?? [])
      if (dayOf(e.startsAt) <= day && dayOf(e.endsAt) >= day)
        items.push({
          key: `e${e.id}`,
          text: `${e.allDay ? '' : `${new Date(e.startsAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} `}${e.title}${e.place ? ` (${e.place})` : ''}`,
          href: e.kind === 'ptm' ? `/calendar/ptm?id=${e.id}` : undefined,
        });
    for (const x of data.data?.exams ?? [])
      if (x.date === day)
        items.push({
          key: `x${x.id}`,
          text: `${t('calendar.exam')}: ${x.title} — ${x.subject}${x.start ? ` ${x.start}` : ''}`,
        });
    return items;
  };
  const toggle = (a: Audience) =>
    setAudience(audience.includes(a) ? audience.filter((x) => x !== a) : [...audience, a]);
  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/events', {
          method: 'POST',
          body: {
            kind,
            title,
            description: description || undefined,
            location: location || undefined,
            ...placeFrom(place),
            audience,
            startsAt: fromLocalInput(startsAt),
            endsAt: fromLocalInput(endsAt),
            allDay,
            slotMinutes: kind === 'ptm' ? Number(slotMinutes) : undefined,
          },
        }),
      t('calendar.created'),
      async (r) => {
        if (kind === 'ptm') router.push(`/calendar/ptm?id=${r.id}`);
        setTitle('');
        setDescription('');
        await data.reload();
      },
    );
  };
  const cancel = (id: string) =>
    void run(
      () => regionApi(tenant, `/v1/events/${id}/cancel`, { method: 'POST' }),
      t('calendar.cancelled'),
      data.reload,
    );
  const label = month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  return (
    <PageShell title={t('calendar.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('calendar.title')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}

      {allowed && (
        <>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <Button
              variant="secondary"
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}
            >
              {t('common.previous')}
            </Button>
            <h2 style={{ fontSize: 20, margin: 0 }} aria-live="polite">
              {label}
            </h2>
            <Button
              variant="secondary"
              onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}
            >
              {t('common.next')}
            </Button>
          </div>
          {data.data && (
            <p>
              <small>{t('calendar.zone', { zone: data.data.timezone })}</small>
            </p>
          )}
          <ol style={{ listStyle: 'none', padding: 0 }}>
            {days.map((d) => {
              const items = on(d);
              if (!items.length) return null;
              return (
                <li
                  key={d}
                  style={{ borderTop: '1px solid var(--eds-color-border)', padding: '8px 0' }}
                >
                  <strong>
                    {new Date(`${d}T00:00:00`).toLocaleDateString(undefined, {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                    })}
                  </strong>
                  <ul>
                    {items.map((i) => (
                      <li key={i.key}>{i.href ? <Link href={i.href}>{i.text}</Link> : i.text}</li>
                    ))}
                  </ul>
                </li>
              );
            })}
          </ol>
          {data.data &&
            !data.data.events.length &&
            !data.data.holidays.length &&
            !data.data.exams.length && <p>{t('calendar.none')}</p>}
          {data.data?.events.some((e) => e.canManage) && (
            <Card title={t('calendar.manage')}>
              <ul>
                {data.data.events
                  .filter((e) => e.canManage)
                  .map((e) => (
                    <li key={e.id}>
                      {e.title} ({t(`calendar.kind.${e.kind}`)}){' '}
                      <Button variant="secondary" disabled={busy} onClick={() => cancel(e.id)}>
                        {t('calendar.cancel')}
                      </Button>
                    </li>
                  ))}
              </ul>
            </Card>
          )}
        </>
      )}

      {canCreate && (
        <Card title={t('calendar.new')}>
          <form onSubmit={create}>
            <SelectField
              label={t('calendar.kind')}
              value={kind}
              onChange={(e) => setKind(e.target.value as Kind)}
              options={KINDS.map((k) => ({ value: k, label: t(`calendar.kind.${k}`) }))}
            />
            <TextField
              label={t('calendar.titleField')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
            <TextAreaField
              label={t('calendar.description')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={5000}
              rows={3}
            />
            <TextField
              label={t('calendar.location')}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              maxLength={200}
            />
            <SelectField
              label={t('comms.place')}
              value={place}
              onChange={(e) => setPlace(e.target.value)}
              options={placeOptions(structure)}
            />
            {kind !== 'ptm' && (
              <fieldset style={{ border: 0, padding: 0, marginBottom: 16 }}>
                <legend style={{ fontWeight: 600 }}>{t('comms.audience')}</legend>
                {AUDIENCES.map((a) => (
                  <label
                    key={a}
                    style={{
                      marginRight: 16,
                      display: 'inline-flex',
                      gap: 6,
                      minHeight: 44,
                      alignItems: 'center',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={audience.includes(a)}
                      onChange={() => toggle(a)}
                    />
                    {audienceLabel(a)}
                  </label>
                ))}
              </fieldset>
            )}
            <TextField
              label={t('calendar.starts')}
              type="datetime-local"
              value={startsAt}
              onChange={(e) => setStartsAt(e.target.value)}
              required
            />
            <TextField
              label={t('calendar.ends')}
              type="datetime-local"
              value={endsAt}
              onChange={(e) => setEndsAt(e.target.value)}
              required
            />
            {kind === 'ptm' ? (
              <TextField
                label={t('ptm.slotMinutes')}
                type="number"
                min={5}
                max={120}
                value={slotMinutes}
                onChange={(e) => setSlotMinutes(e.target.value)}
                required
              />
            ) : (
              <label
                style={{
                  display: 'inline-flex',
                  gap: 6,
                  minHeight: 44,
                  alignItems: 'center',
                  marginBottom: 16,
                }}
              >
                <input
                  type="checkbox"
                  checked={allDay}
                  onChange={(e) => setAllDay(e.target.checked)}
                />
                {t('calendar.allDay')}
              </label>
            )}
            <div>
              <Button type="submit" disabled={busy}>
                {t('calendar.create')}
              </Button>
            </div>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
