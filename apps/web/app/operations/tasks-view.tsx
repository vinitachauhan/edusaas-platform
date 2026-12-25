'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import { uploadFor, when } from '../../lib/comms';
import { branchOptions, dateText, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

export const CATEGORIES = ['repair', 'cleaning', 'electrical', 'plumbing', 'it', 'other'] as const;
export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;

interface TaskRow {
  id: string;
  branchId: string;
  title: string;
  category: string;
  location: string | null;
  priority: string;
  status: string;
  assignee: string | null;
  mine: boolean;
  dueOn: string | null;
  createdAt: string;
}

/** Service tasks (ADR 0011 §9): repairs and chores, raised, assigned and closed with photos. */
export function TasksView() {
  use(browser('Tasks belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('service_tasks.view');
  const { structure } = useStructure(tenant, allowed);
  const [status, setStatus] = useState('active');
  const [mine, setMine] = useState(false);
  const [branch, setBranch] = useState('');
  const qs = new URLSearchParams({
    status,
    ...(mine ? { mine: '1' } : {}),
    ...(branch ? { branchId: branch } : {}),
  });
  const list = useResource<{ canRaise: boolean; tasks: TaskRow[] }>(
    tenant,
    allowed ? `/v1/service-tasks?${qs.toString()}` : null,
  );
  const branches = branchOptions(structure);
  const [newBranch, setNewBranch] = useState('');
  const branchId = newBranch || (branches.length === 1 ? branches[0]!.value : '');
  const workers = useResource<{
    workers: { membershipId: string; name: string; designation: string | null }[];
  }>(
    tenant,
    list.data?.canRaise && branchId ? `/v1/service-tasks/workers?branchId=${branchId}` : null,
  );
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [category, setCategory] = useState<string>('repair');
  const [priority, setPriority] = useState<string>('normal');
  const [location, setLocation] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [assignee, setAssignee] = useState('');
  const [photos, setPhotos] = useState<File[]>([]);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const raise = (e: FormEvent) => {
    e.preventDefault();
    void run(
      async () => {
        const fileIds: string[] = [];
        for (const p of photos) fileIds.push((await uploadFor(tenant, 'task', p)).fileId);
        return regionApi<{ id: string }>(tenant, '/v1/service-tasks', {
          method: 'POST',
          body: {
            branchId,
            title,
            description: description || null,
            category,
            priority,
            location: location || null,
            dueOn: dueOn || null,
            assigneeMembershipId: assignee || null,
            fileIds,
          },
        });
      },
      t('ops.raised'),
      (r) => router.push(`/operations/task?id=${r.id}`),
    );
  };

  return (
    <PageShell title={t('ops.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('ops.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {info && can('visitors.manage') && (
        <p>
          <Link href="/operations/visitors">{t('visitors.title')}</Link>
        </p>
      )}
      {allowed && (
        <>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <SelectField
              label={t('ops.status')}
              value={status}
              onChange={(e) => setStatus(e.target.value)}
              options={['active', 'open', 'in_progress', 'done', 'cancelled'].map((s) => ({
                value: s,
                label: t(`ops.status.${s}` as 'ops.status.open'),
              }))}
            />
            {branches.length > 1 && (
              <SelectField
                label={t('ops.branch')}
                value={branch}
                onChange={(e) => setBranch(e.target.value)}
                options={[{ value: '', label: t('ops.allBranches') }, ...branches]}
              />
            )}
            <label style={{ display: 'inline-flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
              <input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} />
              {t('ops.mine')}
            </label>
          </div>
          {list.data && !list.data.tasks.length && <p>{t('ops.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {list.data?.tasks.map((x) => (
              <li
                key={x.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <Link href={`/operations/task?id=${x.id}`} style={{ fontWeight: 600 }}>
                  {x.title}
                </Link>
                <br />
                <small>
                  {t(`ops.priority.${x.priority}` as 'ops.priority.normal')} ·{' '}
                  {t(`ops.category.${x.category}` as 'ops.category.other')} ·{' '}
                  {t(`ops.status.${x.status}` as 'ops.status.open')}
                  {x.location ? ` · ${x.location}` : ''}
                  {x.assignee ? ` · ${x.assignee}` : ` · ${t('ops.unassigned')}`}
                  {x.dueOn ? ` · ${t('ops.dueOn', { date: dateText(x.dueOn) })}` : ''} ·{' '}
                  {when(x.createdAt)}
                </small>
              </li>
            ))}
          </ul>
        </>
      )}
      {list.data?.canRaise && (
        <Card title={t('ops.new')}>
          <form onSubmit={raise}>
            {branches.length > 1 && (
              <SelectField
                label={t('ops.branch')}
                value={newBranch}
                onChange={(e) => setNewBranch(e.target.value)}
                required
                options={[{ value: '', label: t('common.choose') }, ...branches]}
              />
            )}
            <TextField
              label={t('ops.titleField')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
            <TextAreaField
              label={t('ops.description')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={4000}
              rows={3}
            />
            <SelectField
              label={t('ops.category')}
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              options={CATEGORIES.map((c) => ({ value: c, label: t(`ops.category.${c}`) }))}
            />
            <SelectField
              label={t('ops.priority')}
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              options={PRIORITIES.map((p) => ({ value: p, label: t(`ops.priority.${p}`) }))}
            />
            <TextField
              label={t('ops.location')}
              value={location}
              onChange={(e) => setLocation(e.target.value)}
              maxLength={200}
            />
            <TextField
              label={t('ops.dueOnField')}
              type="date"
              value={dueOn}
              onChange={(e) => setDueOn(e.target.value)}
            />
            {workers.data && (
              <SelectField
                label={t('ops.assignTo')}
                value={assignee}
                onChange={(e) => setAssignee(e.target.value)}
                options={[
                  { value: '', label: t('ops.unassigned') },
                  ...workers.data.workers.map((w) => ({
                    value: w.membershipId,
                    label: w.designation ? `${w.name} (${w.designation})` : w.name,
                  })),
                ]}
              />
            )}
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
            </div>
            <Button type="submit" disabled={busy || !branchId}>
              {t('ops.raise')}
            </Button>
          </form>
        </Card>
      )}
      {info && can('service_tasks.manage') && <OpsSettings />}
    </PageShell>
  );
}

function OpsSettings() {
  const { tenant } = useTenant();
  const s = useResource<{
    taskPhotoRequired: boolean;
    visitorRetentionDays: number;
    canEdit: boolean;
  }>(tenant, '/v1/operations/settings');
  const [photo, setPhoto] = useState<boolean | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const { notice, error, busy, run } = useAction();
  if (!tenant || !s.data?.canEdit) return null;
  const photoValue = photo ?? s.data.taskPhotoRequired;
  const daysValue = days ?? String(s.data.visitorRetentionDays);
  return (
    <Card title={t('ops.settings')}>
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            () =>
              regionApi(tenant, '/v1/operations/settings', {
                method: 'PUT',
                body: { taskPhotoRequired: photoValue, visitorRetentionDays: Number(daysValue) },
              }),
            t('common.saved'),
            s.reload,
          );
        }}
      >
        <label style={{ display: 'flex', gap: 6, minHeight: 44, alignItems: 'center' }}>
          <input
            type="checkbox"
            checked={photoValue}
            onChange={(e) => setPhoto(e.target.checked)}
          />
          {t('ops.photoRequired')}
        </label>
        <TextField
          label={t('ops.retention')}
          hint={t('ops.retentionHint')}
          type="number"
          min={30}
          max={3650}
          value={daysValue}
          onChange={(e) => setDays(e.target.value)}
          required
        />
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}
