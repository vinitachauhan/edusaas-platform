'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, type ReactNode, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextAreaField, TextField } from '@edusaas/ui';
import { bytes, type FileInfo, openFile, uploadFor, when } from '../../../lib/comms';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Submission {
  id: string;
  body: string | null;
  file: FileInfo | null;
  submittedAt: string;
  late: boolean;
  status: 'submitted' | 'graded' | 'returned';
  marks: number | null;
  feedback: string | null;
}

interface Item {
  id: string;
  group: string;
  subject: string;
  title: string;
  instructions: string | null;
  dueAt: string;
  maxMarks: number | null;
  allowLate: boolean;
  status: 'draft' | 'published';
  author: string | null;
  file: FileInfo | null;
  canManage: boolean;
  students: {
    studentId: string;
    name: string;
    canSubmit: boolean;
    submission: Submission | null;
  }[];
}

interface Roster {
  maxMarks: number | null;
  students: {
    studentId: string;
    name: string;
    admissionNo: string | null;
    submission: Submission | null;
  }[];
}

/** One piece of homework: read it, submit an answer, or (teachers) publish and grade. */
export function HomeworkItemView() {
  use(browser('Homework belongs to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('lms.view');
  const item = useResource<Item>(tenant, allowed && id ? `/v1/assignments/${id}` : null);
  const teach = !!item.data?.canManage;
  const roster = useResource<Roster>(
    tenant,
    teach && item.data?.status === 'published' ? `/v1/assignments/${id}/submissions` : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const reload = async () => {
    await item.reload();
    await roster.reload();
  };
  const open = (f: FileInfo) => void run(() => openFile(tenant, f.id));
  const fileLink = (f: FileInfo) => (
    <Button variant="secondary" onClick={() => open(f)}>
      {f.filename} ({bytes(f.size)})
    </Button>
  );

  return (
    <PageShell title={t('hw.title')}>
      <p>
        <Link href="/homework">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{item.data?.title ?? t('hw.title')}</h1>
      {(tenantError || item.error) && <Alert tone="error">{tenantError ?? item.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {item.data && (
        <>
          <p>
            {item.data.subject} · {item.data.group} · {t('hw.due', { at: when(item.data.dueAt) })}
            {item.data.maxMarks !== null && ` · ${t('hw.outOf', { max: item.data.maxMarks })}`}
            {item.data.allowLate && ` · ${t('hw.lateOk')}`}
          </p>
          {item.data.instructions && (
            <p style={{ whiteSpace: 'pre-wrap' }}>{item.data.instructions}</p>
          )}
          {item.data.file && fileLink(item.data.file)}
          {teach && item.data.status === 'draft' && (
            <Alert>
              {t('hw.isDraft')}{' '}
              <Button
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      regionApi<{ notified: number }>(tenant, `/v1/assignments/${id}/publish`, {
                        method: 'POST',
                      }),
                    t('hw.published'),
                    reload,
                  )
                }
              >
                {t('hw.publish')}
              </Button>
            </Alert>
          )}
          {item.data.students.map((s) => (
            <SubmitCard
              key={s.studentId}
              itemId={id}
              student={s}
              busy={busy}
              run={run}
              onDone={reload}
              fileLink={fileLink}
            />
          ))}
          {teach && roster.data && (
            <Card title={t('hw.submissions')}>
              {roster.error && <Alert tone="error">{roster.error}</Alert>}
              <ul style={{ listStyle: 'none', padding: 0 }}>
                {roster.data.students.map((s) => (
                  <li
                    key={s.studentId}
                    style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
                  >
                    <strong>{s.name}</strong>
                    {s.admissionNo && <small> · {s.admissionNo}</small>}
                    {!s.submission ? (
                      <div>
                        <small>{t('hw.notSubmitted')}</small>
                      </div>
                    ) : (
                      <GradeRow
                        submission={s.submission}
                        name={s.name}
                        maxMarks={roster.data!.maxMarks}
                        busy={busy}
                        run={run}
                        onDone={reload}
                        fileLink={fileLink}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}

type Run = ReturnType<typeof useAction>['run'];
type FL = (f: FileInfo) => ReactNode;

function SubmitCard({
  itemId,
  student,
  busy,
  run,
  onDone,
  fileLink,
}: {
  itemId: string;
  student: Item['students'][number];
  busy: boolean;
  run: Run;
  onDone: () => Promise<void>;
  fileLink: FL;
}) {
  const { tenant } = useTenant();
  const [body, setBody] = useState(student.submission?.body ?? '');
  const [file, setFile] = useState<File | null>(null);
  const s = student.submission;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!tenant) return;
    void run(
      async () => {
        const fileId = file ? (await uploadFor(tenant, 'submission', file)).fileId : undefined;
        return regionApi<{ late: boolean }>(tenant, `/v1/assignments/${itemId}/submit`, {
          method: 'POST',
          body: { body: body || null, fileId },
        });
      },
      t('hw.submitted'),
      onDone,
    );
  };
  return (
    <Card title={student.name}>
      {s ? (
        <>
          <p>
            {t(`hw.status.${s.status}`)} · {when(s.submittedAt)}
            {s.late && ` · ${t('hw.late')}`}
            {s.marks !== null && ` · ${t('hw.marks', { marks: s.marks })}`}
          </p>
          {s.feedback && <p>{t('hw.feedback', { text: s.feedback })}</p>}
          {s.file && fileLink(s.file)}
        </>
      ) : (
        <p>{t('hw.notSubmitted')}</p>
      )}
      {student.canSubmit && (
        <form onSubmit={submit}>
          <TextAreaField
            label={t('hw.answer')}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={10000}
            rows={5}
          />
          <div style={{ marginBottom: 16 }}>
            <label style={{ fontWeight: 600, display: 'block' }}>
              {t('hw.attachAnswer')}
              <input
                type="file"
                onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                style={{ display: 'block', marginTop: 4 }}
              />
            </label>
          </div>
          <Button type="submit" disabled={busy || (!body.trim() && !file)}>
            {s ? t('hw.resubmit') : t('hw.submit')}
          </Button>
        </form>
      )}
    </Card>
  );
}

function GradeRow({
  submission: s,
  name,
  maxMarks,
  busy,
  run,
  onDone,
  fileLink,
}: {
  submission: Submission;
  name: string;
  maxMarks: number | null;
  busy: boolean;
  run: Run;
  onDone: () => Promise<void>;
  fileLink: FL;
}) {
  const { tenant } = useTenant();
  const [marks, setMarks] = useState(s.marks === null ? '' : String(s.marks));
  const [feedback, setFeedback] = useState(s.feedback ?? '');
  const act = (action: 'grade' | 'return') =>
    tenant &&
    void run(
      () =>
        regionApi(tenant, `/v1/submissions/${s.id}/grade`, {
          method: 'POST',
          body: {
            action,
            marks: action === 'grade' && marks !== '' ? Number(marks) : null,
            feedback: feedback || null,
          },
        }),
      action === 'grade' ? t('hw.graded') : t('hw.returnedDone'),
      onDone,
    );
  return (
    <div>
      <small>
        {t(`hw.status.${s.status}`)} · {when(s.submittedAt)}
        {s.late && ` · ${t('hw.late')}`}
      </small>
      {s.body && <p style={{ whiteSpace: 'pre-wrap' }}>{s.body}</p>}
      {s.file && fileLink(s.file)}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        {maxMarks !== null && (
          <TextField
            label={t('hw.marksFor', { name, max: maxMarks })}
            type="number"
            min={0}
            max={maxMarks}
            step="0.5"
            value={marks}
            onChange={(e) => setMarks(e.target.value)}
          />
        )}
        <TextField
          label={t('hw.feedbackFor', { name })}
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          maxLength={2000}
        />
        <Button disabled={busy} onClick={() => act('grade')}>
          {t('hw.grade')}
        </Button>
        <Button
          variant="secondary"
          disabled={busy || !feedback.trim()}
          onClick={() => act('return')}
        >
          {t('hw.return')}
        </Button>
      </div>
    </div>
  );
}
