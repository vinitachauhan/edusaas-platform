'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button, Card } from '@edusaas/ui';
import { lowBandwidth, when } from '../../lib/comms';
import { money } from '../../lib/money';
import { type CurrentTenant, regionApi } from '../../lib/tenant';

interface BranchWidget {
  branchId: string;
  name?: string;
  students: number;
  staff: number;
  attendance?: { marked: number; present: number; rate: number | null };
  fees?: {
    collectedTodayMinor: number;
    collectedMonthMinor: number;
    outstandingMinor: number;
    defaulters: number;
  };
  openEnquiries?: number;
  openTasks?: number;
  visitorsInside?: number;
}

interface Dash {
  asOf: string;
  today: string;
  currency: string;
  lite: boolean;
  branches: BranchWidget[] | null;
  teacher: {
    lessonsToday: number;
    registersToMark: number;
    awaitingGrading: number | null;
    unreadMessages: number;
    lessons?: {
      slotId: string;
      group: string;
      subject: string;
      period: string;
      startsAt: string | null;
      marked: boolean;
    }[];
  } | null;
  children:
    | {
        studentId: string;
        name: string;
        self: boolean;
        attendance: { today: string | null; rate30: number | null } | null;
        fees: { dueMinor: number; overdueMinor: number } | null;
        homeworkDue: number | { id: string; title: string; dueAt: string }[] | null;
        latestResult: { name: string; percentage: number | null; grade: string | null } | null;
      }[]
    | null;
  everyone: {
    unreadNotices: number;
    unreadPosts: number;
    upcomingEvents:
      number | { id: string; title: string; kind: string; startsAt: string; allDay: boolean }[];
    ptmBookings:
      | number
      | {
          slotId: string;
          eventId: string;
          title: string;
          startsAt: string;
          student: string | null;
        }[];
  } | null;
}

const pct = (r: number | null | undefined) => (r === null || r === undefined ? '—' : `${r}%`);

function Stat({ label, value, href }: { label: string; value: string | number; href?: string }) {
  const body = (
    <>
      <span style={{ display: 'block', fontSize: 24, fontWeight: 700 }}>{value}</span>
      <span style={{ fontSize: 14 }}>{label}</span>
    </>
  );
  return (
    <li
      style={{
        minWidth: 130,
        padding: 12,
        border: '1px solid var(--eds-color-border)',
        borderRadius: 8,
      }}
    >
      {href ? (
        <Link href={href} style={{ color: 'inherit', textDecoration: 'none' }}>
          {body}
        </Link>
      ) : (
        body
      )}
    </li>
  );
}

const row = {
  listStyle: 'none',
  padding: 0,
  display: 'flex',
  flexWrap: 'wrap',
  gap: 12,
  margin: 0,
} as const;

/** The role dashboard (ADR 0011 §11): widgets for what each person looks after. */
export function Dashboard({ tenant }: { tenant: CurrentTenant }) {
  const [data, setData] = useState<Dash | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const fetchDash = useCallback(
    (fresh: boolean) => {
      const q = new URLSearchParams({
        ...(lowBandwidth() ? { lite: '1' } : {}),
        ...(fresh ? { fresh: '1' } : {}),
      }).toString();
      return regionApi<Dash>(tenant, `/v1/dashboard${q ? `?${q}` : ''}`).then(
        (d) => {
          setData(d);
          setFailed(false);
        },
        () => setFailed(true),
      );
    },
    [tenant],
  );
  useEffect(() => {
    void fetchDash(false);
  }, [fetchDash]);
  const load = (fresh: boolean) => {
    setBusy(true);
    void fetchDash(fresh).finally(() => setBusy(false));
  };

  if (failed) return <p>{t('dash.unavailable')}</p>;
  if (!data) return <p>{t('common.loading')}</p>;
  const count = (v: number | unknown[]) => (typeof v === 'number' ? v : v.length);
  const nothing =
    !data.branches?.length && !data.teacher && !data.children?.length && !data.everyone;

  return (
    <section aria-labelledby="dash-title">
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <h2 id="dash-title" style={{ fontSize: 20, margin: 0 }}>
          {t('dash.title')}
        </h2>
        <small>{t('dash.asOf', { at: when(data.asOf) })}</small>
        <Button variant="secondary" disabled={busy} onClick={() => load(true)}>
          {t('dash.refresh')}
        </Button>
      </div>
      {nothing && <p>{t('dash.nothing')}</p>}

      {data.everyone && (
        <Card title={t('dash.forYou')}>
          <ul style={row}>
            <Stat
              label={t('dash.unreadNotices')}
              value={data.everyone.unreadNotices}
              href="/notices"
            />
            <Stat
              label={t('dash.unreadPosts')}
              value={data.everyone.unreadPosts}
              href="/notices/feed"
            />
            <Stat
              label={t('dash.upcoming')}
              value={count(data.everyone.upcomingEvents)}
              href="/calendar"
            />
            <Stat label={t('dash.ptm')} value={count(data.everyone.ptmBookings)} href="/calendar" />
          </ul>
          {Array.isArray(data.everyone.upcomingEvents) &&
            data.everyone.upcomingEvents.length > 0 && (
              <ul>
                {data.everyone.upcomingEvents.map((e) => (
                  <li key={e.id}>
                    {e.kind === 'ptm' ? (
                      <Link href={`/calendar/ptm?id=${e.id}`}>{e.title}</Link>
                    ) : (
                      e.title
                    )}{' '}
                    · {when(e.startsAt)}
                  </li>
                ))}
              </ul>
            )}
          {Array.isArray(data.everyone.ptmBookings) &&
            data.everyone.ptmBookings.map((p) => (
              <p key={p.slotId}>
                <Link href={`/calendar/ptm?id=${p.eventId}`}>{p.title}</Link> · {when(p.startsAt)}
                {p.student ? ` · ${p.student}` : ''}
              </p>
            ))}
        </Card>
      )}

      {data.teacher && (
        <Card title={t('dash.teaching')}>
          <ul style={row}>
            <Stat
              label={t('dash.lessonsToday')}
              value={data.teacher.lessonsToday}
              href="/attendance"
            />
            <Stat
              label={t('dash.registers')}
              value={data.teacher.registersToMark}
              href="/attendance"
            />
            {data.teacher.awaitingGrading !== null && (
              <Stat
                label={t('dash.grading')}
                value={data.teacher.awaitingGrading}
                href="/homework"
              />
            )}
            <Stat label={t('dash.messages')} value={data.teacher.unreadMessages} href="/messages" />
          </ul>
          {data.teacher.lessons && data.teacher.lessons.length > 0 && (
            <ul>
              {data.teacher.lessons.map((l) => (
                <li key={l.slotId}>
                  {l.startsAt ?? l.period} · {l.subject} · {l.group} ·{' '}
                  {l.marked ? t('dash.marked') : t('dash.notMarked')}
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {data.children?.map((c) => (
        <Card key={c.studentId} title={c.self ? t('dash.me') : (c.name ?? '')}>
          <ul style={row}>
            {c.attendance && (
              <Stat
                label={t('dash.attendance30')}
                value={pct(c.attendance.rate30)}
                href="/attendance/mine"
              />
            )}
            {c.attendance && (
              <Stat
                label={t('dash.today')}
                value={
                  c.attendance.today
                    ? t(`dash.att.${c.attendance.today}` as 'dash.att.present')
                    : '—'
                }
              />
            )}
            {c.fees && (
              <Stat
                label={t('dash.feesDue')}
                value={money(c.fees.dueMinor, data.currency)}
                href="/fees/mine"
              />
            )}
            {c.homeworkDue !== null && (
              <Stat label={t('dash.homework')} value={count(c.homeworkDue)} href="/homework" />
            )}
            {c.latestResult && (
              <Stat
                label={c.latestResult.name}
                value={
                  c.latestResult.grade ??
                  (c.latestResult.percentage === null ? '—' : `${c.latestResult.percentage}%`)
                }
                href="/results/mine"
              />
            )}
          </ul>
          {Array.isArray(c.homeworkDue) && c.homeworkDue.length > 0 && (
            <ul>
              {c.homeworkDue.map((h) => (
                <li key={h.id}>
                  <Link href={`/homework/view?id=${h.id}`}>{h.title}</Link> ·{' '}
                  {t('hw.due', { at: when(h.dueAt) })}
                </li>
              ))}
            </ul>
          )}
        </Card>
      ))}

      {data.branches?.map((b) => (
        <Card key={b.branchId} title={b.name ?? t('dash.branch')}>
          <ul style={row}>
            <Stat label={t('dash.students')} value={b.students} />
            <Stat label={t('dash.staff')} value={b.staff} />
            {b.attendance && (
              <Stat
                label={t('dash.attendanceToday')}
                value={pct(b.attendance.rate)}
                href="/reports"
              />
            )}
            {b.fees && (
              <Stat
                label={t('dash.collectedToday')}
                value={money(b.fees.collectedTodayMinor, data.currency)}
                href="/fees"
              />
            )}
            {b.fees && (
              <Stat
                label={t('dash.collectedMonth')}
                value={money(b.fees.collectedMonthMinor, data.currency)}
                href="/fees"
              />
            )}
            {b.fees && (
              <Stat
                label={t('dash.outstanding')}
                value={money(b.fees.outstandingMinor, data.currency)}
                href="/fees"
              />
            )}
            {b.fees && (
              <Stat label={t('dash.defaulters')} value={b.fees.defaulters} href="/reports" />
            )}
            {b.openEnquiries !== undefined && (
              <Stat label={t('dash.enquiries')} value={b.openEnquiries} href="/admissions" />
            )}
            {b.openTasks !== undefined && (
              <Stat label={t('dash.tasks')} value={b.openTasks} href="/operations" />
            )}
            {b.visitorsInside !== undefined && (
              <Stat
                label={t('dash.visitors')}
                value={b.visitorsInside}
                href="/operations/visitors"
              />
            )}
          </ul>
        </Card>
      ))}
    </section>
  );
}
