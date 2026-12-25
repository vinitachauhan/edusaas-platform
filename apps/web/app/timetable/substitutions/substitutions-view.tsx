'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { type Slot, todayIn } from '../../../lib/attendance';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Need {
  slot: Slot;
  substitution: {
    id: string;
    cancelled: boolean;
    substituteStaffId: string | null;
    substituteName: string | null;
  } | null;
}
interface Suggestion {
  staffId: string;
  name: string;
  designation: string | null;
  teachesSubject: boolean;
  lessonsThatDay: number;
}
interface SubRow {
  id: string;
  date: string;
  cancelled: boolean;
  reason: string | null;
  substituteName: string | null;
  slot: Slot;
}

/** Cover for an absent teacher's lessons, one day at a time (ADR 0008 §2). */
export function SubstitutionsView() {
  use(browser('Substitutions belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('substitutions.manage');
  const [picked, setDate] = useState<string | null>(null);
  const date = picked ?? (info ? todayIn(info.tenant.timezone) : '');
  const [staffId, setStaffId] = useState('');
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const staff = useResource<{ id: string; fullName: string }[]>(
    tenant,
    allowed ? '/v1/staff' : null,
  );
  const needs = useResource<{ lessons: Need[] }>(
    tenant,
    allowed && staffId && date ? `/v1/substitutions/needs?staffId=${staffId}&date=${date}` : null,
  );
  const list = useResource<{ substitutions: SubRow[] }>(
    tenant,
    allowed && date ? `/v1/substitutions?date=${date}` : null,
  );
  const suggest = useResource<{ suggestions: Suggestion[] }>(
    tenant,
    allowed && open ? `/v1/substitutions/suggest?slotId=${open}&date=${date}` : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const reload = () => Promise.all([needs.reload(), list.reload()]);
  const assign = (slot: Slot, body: { substituteStaffId?: string; cancelled?: boolean }) =>
    run(
      () =>
        regionApi(tenant, '/v1/substitutions', {
          method: 'POST',
          body: { slotId: slot.id, date, reason: reason || null, ...body },
        }),
      body.cancelled ? t('subs.cancelledDone') : t('subs.assigned'),
      async () => {
        setOpen(null);
        await reload();
      },
    );
  const remove = (id: string) =>
    run(
      () => regionApi(tenant, `/v1/substitutions/${id}`, { method: 'DELETE' }),
      t('subs.removed'),
      reload,
    );

  return (
    <PageShell title={t('subs.title')}>
      <p>
        <Link href="/timetable">{t('timetable.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('subs.title')}</h1>
      <p>{t('subs.intro')}</p>
      {tenantError && <Alert tone="error">{tenantError}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || needs.error || list.error) && (
        <Alert tone="error">{error ?? needs.error ?? list.error}</Alert>
      )}
      {allowed && (
        <Card title={t('subs.whoIsAway')}>
          <TextField
            label={t('subs.date')}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <SelectField
            label={t('subs.teacher')}
            value={staffId}
            onChange={(e) => setStaffId(e.target.value)}
            options={[
              { value: '', label: t('common.choose') },
              ...(staff.data ?? []).map((s) => ({ value: s.id, label: s.fullName })),
            ]}
          />
          <TextField
            label={t('subs.reason')}
            hint={t('common.optional')}
            value={reason}
            maxLength={300}
            onChange={(e) => setReason(e.target.value)}
          />
        </Card>
      )}
      {needs.data && (
        <Card title={t('subs.lessons', { date: dateText(date) })}>
          {!needs.data.lessons.length && <p>{t('subs.noLessons')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {needs.data.lessons.map(({ slot, substitution }) => (
              <li
                key={slot.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <strong>
                  {slot.periodName} ({slot.startsAt}–{slot.endsAt})
                </strong>{' '}
                · {slot.groupName} · {slot.subjectName}
                <p style={{ margin: '4px 0' }}>
                  {substitution
                    ? substitution.cancelled
                      ? t('subs.isCancelled')
                      : t('subs.coveredBy', { name: substitution.substituteName ?? '' })
                    : t('subs.uncovered')}
                </p>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  <Button
                    variant="secondary"
                    aria-expanded={open === slot.id}
                    onClick={() => setOpen(open === slot.id ? null : slot.id)}
                  >
                    {t('subs.findCover')}
                    <span className="eds-sr-only">
                      {' '}
                      {slot.periodName}, {slot.groupName}
                    </span>
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => void assign(slot, { cancelled: true })}
                  >
                    {t('subs.cancelLesson')}
                    <span className="eds-sr-only">
                      {' '}
                      {slot.periodName}, {slot.groupName}
                    </span>
                  </Button>
                </div>
                {open === slot.id && (
                  <div style={{ marginTop: 8 }}>
                    {suggest.error && <Alert tone="error">{suggest.error}</Alert>}
                    {suggest.data && !suggest.data.suggestions.length && (
                      <p>{t('subs.nobodyFree')}</p>
                    )}
                    <ul>
                      {suggest.data?.suggestions.map((s) => (
                        <li key={s.staffId} style={{ marginBottom: 6 }}>
                          {s.name}
                          {s.teachesSubject && ` · ${t('subs.teachesSubject')}`} ·{' '}
                          {t('subs.load', { count: s.lessonsThatDay })}{' '}
                          <Button
                            disabled={busy}
                            onClick={() => void assign(slot, { substituteStaffId: s.staffId })}
                          >
                            {t('subs.choose')}
                            <span className="eds-sr-only"> {s.name}</span>
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {list.data && (
        <Card title={t('subs.arranged', { date: dateText(date) })}>
          {!list.data.substitutions.length ? (
            <p>{t('subs.none')}</p>
          ) : (
            <table className="eds-table">
              <thead>
                <tr>
                  <th scope="col">{t('timetable.period')}</th>
                  <th scope="col">{t('timetable.group')}</th>
                  <th scope="col">{t('subs.usualTeacher')}</th>
                  <th scope="col">{t('subs.cover')}</th>
                  <th scope="col">{t('common.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.substitutions.map((s) => (
                  <tr key={s.id}>
                    <td>
                      {s.slot.periodName} ({s.slot.startsAt}–{s.slot.endsAt})
                    </td>
                    <td>{s.slot.groupName}</td>
                    <td>{s.slot.staffName ?? '—'}</td>
                    <td>{s.cancelled ? t('subs.isCancelled') : s.substituteName}</td>
                    <td>
                      <Button variant="secondary" disabled={busy} onClick={() => void remove(s.id)}>
                        {t('common.remove')}
                        <span className="eds-sr-only">
                          {' '}
                          {s.slot.periodName}, {s.slot.groupName}
                        </span>
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      )}
    </PageShell>
  );
}
