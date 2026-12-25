'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField } from '@edusaas/ui';
import { type FileInfo, openFile, uploadFor, when } from '../../../lib/comms';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

type Action = 'assign' | 'start' | 'done' | 'reopen' | 'cancel' | 'note';

interface Task {
  id: string;
  branchId: string;
  title: string;
  description: string | null;
  category: string;
  location: string | null;
  priority: string;
  status: string;
  dueOn: string | null;
  createdAt: string;
  assigneeMembershipId: string | null;
  assignee: string | null;
  photoRequired: boolean;
  actions: Record<Action, boolean>;
  history: {
    id: string;
    kind: string;
    note: string | null;
    actor: string | null;
    at: string;
    files: FileInfo[];
  }[];
}

/** One service task: its history, photos and the next step. */
export function TaskView() {
  use(browser('Tasks belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id') ?? '';
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('service_tasks.view');
  const task = useResource<Task>(tenant, allowed && id ? `/v1/service-tasks/${id}` : null);
  const workers = useResource<{
    workers: { membershipId: string; name: string; designation: string | null }[];
  }>(
    tenant,
    task.data?.actions.assign ? `/v1/service-tasks/workers?branchId=${task.data.branchId}` : null,
  );
  const [note, setNote] = useState('');
  const [photos, setPhotos] = useState<File[]>([]);
  const [assignee, setAssignee] = useState('');
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const act = (action: Action) =>
    void run(
      async () => {
        const fileIds: string[] = [];
        for (const p of photos) fileIds.push((await uploadFor(tenant, 'task', p)).fileId);
        return regionApi(tenant, `/v1/service-tasks/${id}/action`, {
          method: 'POST',
          body: {
            action,
            note: note || null,
            fileIds,
            ...(action === 'assign' ? { assigneeMembershipId: assignee } : {}),
          },
        });
      },
      t(`ops.did.${action}`),
      async () => {
        setNote('');
        setPhotos([]);
        await task.reload();
      },
    );
  const x = task.data;
  const needPhoto = !!x?.photoRequired && !photos.length;

  return (
    <PageShell title={t('ops.title')}>
      <p>
        <Link href="/operations">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{x?.title ?? t('ops.title')}</h1>
      {(tenantError || task.error) && <Alert tone="error">{tenantError ?? task.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {x && (
        <>
          <p>
            {t(`ops.status.${x.status}` as 'ops.status.open')} ·{' '}
            {t(`ops.priority.${x.priority}` as 'ops.priority.normal')} ·{' '}
            {t(`ops.category.${x.category}` as 'ops.category.other')}
            {x.location ? ` · ${x.location}` : ''} · {x.assignee ?? t('ops.unassigned')}
            {x.dueOn ? ` · ${t('ops.dueOn', { date: dateText(x.dueOn) })}` : ''}
          </p>
          {x.description && <p style={{ whiteSpace: 'pre-wrap' }}>{x.description}</p>}

          {Object.values(x.actions).some(Boolean) && (
            <Card title={t('ops.next')}>
              {x.actions.note && (
                <>
                  <TextAreaField
                    label={t('ops.note')}
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    maxLength={2000}
                    rows={2}
                  />
                  <div style={{ marginBottom: 16 }}>
                    <label style={{ fontWeight: 600, display: 'block' }}>
                      {t('ops.photos')}
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        multiple
                        onChange={(e) => setPhotos([...(e.target.files ?? [])].slice(0, 5))}
                        style={{ display: 'block', marginTop: 4 }}
                      />
                    </label>
                    {x.actions.done && x.photoRequired && <small>{t('ops.photoNeeded')}</small>}
                  </div>
                </>
              )}
              {x.actions.assign && workers.data && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                  <SelectField
                    label={t('ops.assignTo')}
                    value={assignee}
                    onChange={(e) => setAssignee(e.target.value)}
                    options={[
                      { value: '', label: t('common.choose') },
                      ...workers.data.workers.map((w) => ({
                        value: w.membershipId,
                        label: w.name,
                      })),
                    ]}
                  />
                  <Button
                    variant="secondary"
                    disabled={busy || !assignee}
                    onClick={() => act('assign')}
                  >
                    {t('ops.assign')}
                  </Button>
                </div>
              )}
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {x.actions.start && (
                  <Button disabled={busy} onClick={() => act('start')}>
                    {t('ops.start')}
                  </Button>
                )}
                {x.actions.done && (
                  <Button disabled={busy || needPhoto} onClick={() => act('done')}>
                    {t('ops.done')}
                  </Button>
                )}
                {x.actions.note && (
                  <Button
                    variant="secondary"
                    disabled={busy || (!note.trim() && !photos.length)}
                    onClick={() => act('note')}
                  >
                    {t('ops.addNote')}
                  </Button>
                )}
                {x.actions.reopen && (
                  <Button variant="secondary" disabled={busy} onClick={() => act('reopen')}>
                    {t('ops.reopen')}
                  </Button>
                )}
                {x.actions.cancel && (
                  <Button variant="secondary" disabled={busy} onClick={() => act('cancel')}>
                    {t('ops.cancel')}
                  </Button>
                )}
              </div>
            </Card>
          )}

          <h2 style={{ fontSize: 20 }}>{t('ops.history')}</h2>
          <ol>
            {x.history.map((h) => (
              <li key={h.id} style={{ marginBottom: 8 }}>
                <strong>{t(`ops.event.${h.kind}` as 'ops.event.created')}</strong> · {h.actor ?? ''}{' '}
                · {when(h.at)}
                {h.note && <div style={{ whiteSpace: 'pre-wrap' }}>{h.note}</div>}
                {h.files.map((f) => (
                  <Button
                    key={f.id}
                    variant="secondary"
                    onClick={() => void run(() => openFile(tenant, f.id))}
                  >
                    {t('ops.photo')} {f.filename}
                  </Button>
                ))}
              </li>
            ))}
          </ol>
        </>
      )}
    </PageShell>
  );
}
