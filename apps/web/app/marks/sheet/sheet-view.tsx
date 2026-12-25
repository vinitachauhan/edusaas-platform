'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, TextField } from '@edusaas/ui';
import {
  dateTime,
  type MarkStatus,
  num,
  type SheetStatus,
  sheetLabel,
} from '../../../lib/assessment';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface SheetData {
  assessment: { id: string; name: string; lockOn: string | null; locksAt: string | null };
  component: {
    id: string;
    name: string;
    subjectName: string;
    maxMarks: number;
    passMarks: number | null;
  };
  group: { id: string; name: string };
  sheet: {
    status: SheetStatus;
    returnedNote: string | null;
    submittedAt: string | null;
    approvedAt: string | null;
  };
  locked: boolean;
  can: {
    enter: boolean;
    moderate: boolean;
    editAfterLock: boolean;
    submit: boolean;
    markModerated: boolean;
    approve: boolean;
    return: boolean;
  };
  students: {
    id: string;
    name: string;
    rollNo: string | null;
    score: number | null;
    status: MarkStatus | null;
  }[];
}

interface Entry {
  score: string;
  status: MarkStatus;
}

/** One mark sheet: enter, moderate or change after lock, then move it along Flow 5. */
export function SheetView() {
  use(browser('Mark sheets belong to the organisation open in this tab.'));
  const q = useSearchParams();
  const componentId = q.get('componentId');
  const groupId = q.get('groupId');
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('assessments.view') && !!componentId && !!groupId;
  const data = useResource<SheetData>(
    tenant,
    allowed ? `/v1/marks/sheet?componentId=${componentId}&groupId=${groupId}` : null,
  );
  const { notice, error, busy, run } = useAction();
  const [edits, setEdits] = useState<Record<string, Entry>>({});
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  if (!tenant) return null;
  const d = data.data;
  const editable = !!d && (d.can.enter || d.can.moderate || d.can.editAfterLock);

  const entry = (s: SheetData['students'][number]): Entry =>
    edits[s.id] ?? { score: s.score === null ? '' : String(s.score), status: s.status ?? 'scored' };
  const set = (id: string, patch: Partial<Entry>, s: SheetData['students'][number]) =>
    setEdits({ ...edits, [id]: { ...entry(s), ...patch } });

  const save = () =>
    d &&
    run(
      () =>
        regionApi<{ changed: number }>(tenant, '/v1/marks/sheet', {
          method: 'PUT',
          body: {
            componentId,
            groupId,
            reason: reason || null,
            marks: Object.entries(edits).map(([studentId, e]) => ({
              studentId,
              status: e.status,
              score: e.status === 'scored' && e.score.trim() !== '' ? Number(e.score) : null,
            })),
          },
        }),
      t('marks.saved'),
      () => {
        setEdits({});
        setReason('');
        return data.reload();
      },
    );
  const step = (action: 'submit' | 'moderate' | 'approve' | 'return', done: string) =>
    run(
      () =>
        regionApi(tenant, `/v1/marks/sheet/${action}`, {
          method: 'POST',
          body: { componentId, groupId, note: note || null },
        }),
      done,
      () => {
        setNote('');
        return data.reload();
      },
    );

  const title = d
    ? `${d.assessment.name} · ${d.component.subjectName} ${d.component.name} · ${d.group.name}`
    : t('marks.sheet');
  return (
    <PageShell title={t('marks.sheet')}>
      <p>
        <Link href="/marks">{t('marks.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{title}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {d && (
        <>
          <p>
            {t('marks.statusIs', { status: sheetLabel(d.sheet.status) })} ·{' '}
            {t('marks.outOf', { max: num(d.component.maxMarks) })}
            {d.assessment.locksAt &&
              ` · ${t('marks.locksAt', { at: dateTime(d.assessment.locksAt) })}`}
          </p>
          {d.locked && (
            <Alert tone={d.can.editAfterLock ? 'warning' : 'info'}>
              {d.can.editAfterLock ? t('marks.lockedEditable') : t('marks.lockedReadOnly')}
            </Alert>
          )}
          {d.sheet.returnedNote && d.sheet.status === 'draft' && (
            <Alert tone="warning">{t('marks.returned', { note: d.sheet.returnedNote })}</Alert>
          )}
          {d.can.moderate && <Alert tone="info">{t('marks.moderating')}</Alert>}
          <table className="eds-table">
            <caption className="eds-sr-only">{title}</caption>
            <thead>
              <tr>
                <th scope="col">{t('marks.roll')}</th>
                <th scope="col">{t('attendance.student')}</th>
                <th scope="col">{t('marks.score')}</th>
                <th scope="col">{t('marks.markStatus')}</th>
              </tr>
            </thead>
            <tbody>
              {d.students.map((s) => {
                const e = entry(s);
                return (
                  <tr key={s.id}>
                    <td>{s.rollNo ?? '—'}</td>
                    <th scope="row" style={{ textAlign: 'left', fontWeight: 400 }}>
                      {s.name}
                    </th>
                    <td>
                      {editable ? (
                        <input
                          type="number"
                          inputMode="decimal"
                          min={0}
                          max={d.component.maxMarks}
                          step="0.01"
                          aria-label={t('marks.scoreFor', { name: s.name })}
                          value={e.status === 'scored' ? e.score : ''}
                          disabled={e.status !== 'scored'}
                          onChange={(ev) => set(s.id, { score: ev.target.value }, s)}
                          style={{ font: 'inherit', minHeight: 44, width: 110, padding: '4px 8px' }}
                        />
                      ) : s.status === 'scored' ? (
                        num(s.score)
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      {editable ? (
                        <select
                          aria-label={t('marks.statusFor', { name: s.name })}
                          value={e.status}
                          onChange={(ev) => set(s.id, { status: ev.target.value as MarkStatus }, s)}
                          style={{ font: 'inherit', minHeight: 44 }}
                        >
                          {(['scored', 'absent', 'exempt'] as const).map((st) => (
                            <option key={st} value={st}>
                              {t(`marks.mark.${st}`)}
                            </option>
                          ))}
                        </select>
                      ) : s.status ? (
                        t(`marks.mark.${s.status}`)
                      ) : (
                        t('marks.notEntered')
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {editable && (
            <div style={{ marginTop: 16 }}>
              {d.can.editAfterLock && (
                <TextField
                  label={t('marks.reason')}
                  hint={t('marks.reasonHint')}
                  value={reason}
                  maxLength={500}
                  onChange={(e) => setReason(e.target.value)}
                />
              )}
              <Button
                disabled={
                  busy || !Object.keys(edits).length || (d.can.editAfterLock && !reason.trim())
                }
                onClick={() => void save()}
              >
                {t('marks.save')}
              </Button>
            </div>
          )}
          {(d.can.submit || d.can.markModerated || d.can.approve || d.can.return) && (
            <Card title={t('marks.workflow')}>
              {Object.keys(edits).length > 0 && (
                <Alert tone="warning">{t('marks.saveFirst')}</Alert>
              )}
              {d.can.return && (
                <TextField
                  label={t('marks.returnNote')}
                  value={note}
                  maxLength={500}
                  onChange={(e) => setNote(e.target.value)}
                />
              )}
              <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                {d.can.submit && (
                  <Button disabled={busy} onClick={() => void step('submit', t('marks.submitted'))}>
                    {t('marks.submit')}
                  </Button>
                )}
                {d.can.markModerated && (
                  <Button
                    disabled={busy}
                    onClick={() => void step('moderate', t('marks.moderated'))}
                  >
                    {t('marks.moderate')}
                  </Button>
                )}
                {d.can.approve && (
                  <Button disabled={busy} onClick={() => void step('approve', t('marks.approved'))}>
                    {t('marks.approve')}
                  </Button>
                )}
                {d.can.return && (
                  <Button
                    variant="secondary"
                    disabled={busy || !note.trim()}
                    onClick={() => void step('return', t('marks.sentBack'))}
                  >
                    {t('marks.return')}
                  </Button>
                )}
              </div>
            </Card>
          )}
        </>
      )}
    </PageShell>
  );
}
