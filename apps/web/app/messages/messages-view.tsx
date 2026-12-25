'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { when } from '../../lib/comms';
import { type TimeWindow, WindowsEditor } from '../../components/windows-editor';
import { useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface ConversationRow {
  id: string;
  side: 'staff' | 'guardian';
  with: string;
  student: string;
  studentId: string;
  status: 'open' | 'closed';
  lastMessageAt: string | null;
  unread: number;
}

interface Contacts {
  side: 'staff' | 'guardian';
  student: { id: string; name: string };
  teachers: { membershipId: string; name: string; roles: string[] }[];
  guardians: {
    guardianId: string;
    name: string;
    relationship: string | null;
    hasAccount: boolean;
  }[];
}

interface Hours {
  mine: TimeWindow[] | null;
  organisationDefault: TimeWindow[];
  mode: 'hold' | 'block';
  timezone: string;
}

/** Teacher–parent chat (ADR 0011 §3): my conversations, starting one, my office hours. */
export function MessagesView() {
  use(browser('Conversations belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('messages.send');
  const list = useResource<{ unread: number; conversations: ConversationRow[] }>(
    tenant,
    allowed ? '/v1/conversations' : null,
  );
  const kids = useResource<{
    children: { studentId: string; name: string; self: boolean }[] | null;
  }>(tenant, allowed ? '/v1/dashboard?lite=1' : null);
  const children = (kids.data?.children ?? []).filter((c) => !c.self);
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ id: string; fullName: string; group: string }[]>([]);
  const [studentId, setStudentId] = useState('');
  const [contacts, setContacts] = useState<Contacts | null>(null);
  const [who, setWho] = useState('');
  const { notice, error, busy, run } = useAction();

  if (!tenant) return null;

  const pickStudent = (id: string) => {
    setStudentId(id);
    setContacts(null);
    setWho('');
    if (id)
      void run(
        () => regionApi<Contacts>(tenant, `/v1/contacts?studentId=${id}`),
        undefined,
        setContacts,
      );
  };

  const search = (e: FormEvent) => {
    e.preventDefault();
    if (query.trim().length < 2) return;
    void run(
      () =>
        regionApi<{ students: { id: string; fullName: string; group: string }[] }>(
          tenant,
          `/v1/students?limit=20&q=${encodeURIComponent(query.trim())}`,
        ),
      undefined,
      (r) => setFound(r.students),
    );
  };
  const start = (e: FormEvent) => {
    e.preventDefault();
    if (!contacts || !who) return;
    const body =
      contacts.side === 'guardian'
        ? { studentId, staffMembershipId: who }
        : { studentId, guardianId: who };
    void run(
      () => regionApi<{ id: string }>(tenant, '/v1/conversations', { method: 'POST', body }),
      undefined,
      (r) => router.push(`/messages/thread?id=${r.id}`),
    );
  };
  const studentChoices = children.length
    ? children.map((c) => ({ value: c.studentId, label: c.name }))
    : found.map((s) => ({ value: s.id, label: `${s.fullName} (${s.group})` }));
  const isParent = children.length > 0;

  return (
    <PageShell title={t('chat.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('chat.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {info && can('messages.moderate') && (
        <p>
          <Link href="/messages/moderation">{t('chat.moderation')}</Link>
        </p>
      )}

      {allowed && (
        <>
          {list.data && <p>{t('chat.unread', { count: list.data.unread })}</p>}
          {list.data && !list.data.conversations.length && <p>{t('chat.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {list.data?.conversations.map((c) => (
              <li
                key={c.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <Link
                  href={`/messages/thread?id=${c.id}`}
                  style={{ fontWeight: c.unread ? 700 : 400 }}
                >
                  {c.with || t('chat.unknown')}
                </Link>{' '}
                <span>· {t('chat.about', { student: c.student })}</span>
                {c.unread > 0 && <strong> · {t('chat.newCount', { count: c.unread })}</strong>}
                {c.status === 'closed' && <span> · {t('chat.closed')}</span>}
                <br />
                <small>{c.lastMessageAt ? when(c.lastMessageAt) : t('chat.noMessages')}</small>
              </li>
            ))}
          </ul>

          <Card title={t('chat.start')}>
            {!isParent && (
              <form
                onSubmit={search}
                style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
              >
                <TextField
                  label={t('chat.findStudent')}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  minLength={2}
                />
                <Button type="submit" variant="secondary" disabled={busy}>
                  {t('common.search')}
                </Button>
              </form>
            )}
            {studentChoices.length > 0 && (
              <SelectField
                label={t('chat.student')}
                value={studentId}
                onChange={(e) => pickStudent(e.target.value)}
                options={[{ value: '', label: t('common.choose') }, ...studentChoices]}
              />
            )}
            {contacts && (
              <form onSubmit={start}>
                {contacts.side === 'guardian' ? (
                  contacts.teachers.length ? (
                    <SelectField
                      label={t('chat.teacher')}
                      value={who}
                      onChange={(e) => setWho(e.target.value)}
                      options={[
                        { value: '', label: t('common.choose') },
                        ...contacts.teachers.map((x) => ({
                          value: x.membershipId,
                          label: x.roles.length ? `${x.name} (${x.roles.join(', ')})` : x.name,
                        })),
                      ]}
                    />
                  ) : (
                    <p>{t('chat.noTeachers')}</p>
                  )
                ) : contacts.guardians.length ? (
                  <SelectField
                    label={t('chat.parent')}
                    value={who}
                    onChange={(e) => setWho(e.target.value)}
                    options={[
                      { value: '', label: t('common.choose') },
                      ...contacts.guardians.map((g) => ({
                        value: g.guardianId,
                        label: `${g.name}${g.relationship ? ` (${g.relationship})` : ''}${g.hasAccount ? '' : ` — ${t('chat.noAccount')}`}`,
                      })),
                    ]}
                  />
                ) : (
                  <p>{t('chat.noParents')}</p>
                )}
                <Button type="submit" disabled={busy || !who}>
                  {t('chat.open')}
                </Button>
              </form>
            )}
          </Card>
          {!isParent && <OfficeHours />}
        </>
      )}
    </PageShell>
  );
}

/** A teacher's own office hours; empty goes back to the organisation's. */
function OfficeHours() {
  const { tenant } = useTenant();
  const hours = useResource<Hours>(tenant, '/v1/office-hours');
  const [rows, setRows] = useState<TimeWindow[] | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant || !hours.data) return null;
  const current = rows ?? hours.data.mine ?? hours.data.organisationDefault;
  const save = (windows: TimeWindow[]) =>
    void run(
      () => regionApi(tenant, '/v1/office-hours', { method: 'PUT', body: { windows } }),
      t('chat.hoursSaved'),
      async () => {
        setRows(null);
        await hours.reload();
      },
    );
  return (
    <Card title={t('chat.hours')}>
      <p>
        {hours.data.mode === 'block' ? t('chat.hoursBlock') : t('chat.hoursHold')}{' '}
        {t('chat.hoursZone', { zone: hours.data.timezone })}
      </p>
      {!hours.data.mine && <p>{t('chat.hoursDefault')}</p>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      <WindowsEditor value={current} onChange={setRows} />
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <Button disabled={busy} onClick={() => save(current)}>
          {t('common.save')}
        </Button>
        {hours.data.mine && (
          <Button variant="secondary" disabled={busy} onClick={() => save([])}>
            {t('chat.useDefault')}
          </Button>
        )}
      </div>
    </Card>
  );
}
