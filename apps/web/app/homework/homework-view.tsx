'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import { fromLocalInput, toLocalInput, uploadFor, when } from '../../lib/comms';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

export interface HomeworkRow {
  id: string;
  group: string;
  subject: string;
  title: string;
  dueAt: string;
  maxMarks: number | null;
  allowLate: boolean;
  status: 'draft' | 'published';
  author: string | null;
  canManage: boolean;
  submitted?: number;
  graded?: number;
  returned?: number;
  mine: { studentId: string; status: string; late: boolean; marks: number | null }[];
}

/** Homework and assignments (ADR 0011 §8): what is due, and setting new work. */
export function HomeworkView() {
  use(browser('Homework belongs to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('lms.view');
  const [scope, setScope] = useState<'upcoming' | 'past' | 'all'>('upcoming');
  const list = useResource<{ canCreate: boolean; assignments: HomeworkRow[] }>(
    tenant,
    allowed ? `/v1/assignments?scope=${scope}` : null,
  );
  const canCreate = !!list.data?.canCreate;
  const { structure } = useStructure(tenant, canCreate);
  const [groupId, setGroupId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [title, setTitle] = useState('');
  const [instructions, setInstructions] = useState('');
  const [dueAt, setDueAt] = useState(() => toLocalInput(new Date(Date.now() + 2 * 86_400_000)));
  const [maxMarks, setMaxMarks] = useState('');
  const [allowLate, setAllowLate] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run(
      async () => {
        const fileId = file ? (await uploadFor(tenant, 'assignment', file)).fileId : undefined;
        return regionApi<{ id: string }>(tenant, '/v1/assignments', {
          method: 'POST',
          body: {
            groupId,
            subjectId,
            title,
            instructions: instructions || null,
            dueAt: fromLocalInput(dueAt),
            maxMarks: maxMarks ? Number(maxMarks) : null,
            allowLate,
            fileId,
          },
        });
      },
      t('hw.drafted'),
      (r) => router.push(`/homework/view?id=${r.id}`),
    );
  };
  const status = (h: HomeworkRow) => {
    if (h.status === 'draft') return t('hw.draft');
    if (h.submitted !== undefined)
      return t('hw.counts', { submitted: h.submitted, graded: h.graded ?? 0 });
    if (!h.mine.length) return new Date(h.dueAt) < new Date() ? t('hw.missed') : t('hw.toDo');
    return h.mine
      .map(
        (m) =>
          t(`hw.status.${m.status}` as 'hw.status.submitted') +
          (m.marks !== null ? ` (${m.marks})` : ''),
      )
      .join(', ');
  };

  return (
    <PageShell title={t('hw.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('hw.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {allowed && (
        <>
          <p>
            <Link href="/library">{t('library.title')}</Link>
          </p>
          <SelectField
            label={t('hw.show')}
            value={scope}
            onChange={(e) => setScope(e.target.value as 'upcoming')}
            options={[
              { value: 'upcoming', label: t('hw.upcoming') },
              { value: 'past', label: t('hw.past') },
              { value: 'all', label: t('hw.all') },
            ]}
          />
          {list.data && !list.data.assignments.length && <p>{t('hw.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {list.data?.assignments.map((h) => (
              <li
                key={h.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <Link href={`/homework/view?id=${h.id}`} style={{ fontWeight: 600 }}>
                  {h.title}
                </Link>
                <br />
                <small>
                  {h.subject} · {h.group} · {t('hw.due', { at: when(h.dueAt) })} · {status(h)}
                </small>
              </li>
            ))}
          </ul>
        </>
      )}

      {canCreate && (
        <Card title={t('hw.new')}>
          <form onSubmit={create}>
            <SelectField
              label={t('hw.group')}
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              required
              options={[{ value: '', label: t('common.choose') }, ...groupOptions(structure)]}
            />
            <SelectField
              label={t('hw.subject')}
              value={subjectId}
              onChange={(e) => setSubjectId(e.target.value)}
              required
              options={[
                { value: '', label: t('common.choose') },
                ...(structure?.subjects ?? []).map((s) => ({ value: s.id, label: s.name })),
              ]}
            />
            <TextField
              label={t('hw.titleField')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
            <TextAreaField
              label={t('hw.instructions')}
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              maxLength={10000}
              rows={5}
            />
            <TextField
              label={t('hw.dueAt')}
              type="datetime-local"
              value={dueAt}
              onChange={(e) => setDueAt(e.target.value)}
              required
            />
            <TextField
              label={t('hw.maxMarks')}
              hint={t('hw.maxMarksHint')}
              type="number"
              min={1}
              max={9999}
              value={maxMarks}
              onChange={(e) => setMaxMarks(e.target.value)}
            />
            <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={allowLate}
                onChange={(e) => setAllowLate(e.target.checked)}
              />
              {t('hw.allowLate')}
            </label>
            <div style={{ marginBottom: 16 }}>
              <label style={{ fontWeight: 600, display: 'block' }}>
                {t('comms.attach')}
                <input
                  type="file"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  style={{ display: 'block', marginTop: 4 }}
                />
              </label>
            </div>
            <Button type="submit" disabled={busy}>
              {t('hw.saveDraft')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
