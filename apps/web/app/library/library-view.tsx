'use client';

import Link from 'next/link';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextAreaField, TextField } from '@edusaas/ui';
import { bytes, type FileInfo, openFile, uploadFor, when } from '../../lib/comms';
import { groupOptions, useAction, useResource, useStructure } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Material {
  id: string;
  title: string;
  description: string | null;
  kind: 'file' | 'link';
  url: string | null;
  file: FileInfo | null;
  subject: string;
  group: string | null;
  author: string | null;
  createdAt: string;
  canManage: boolean;
}

interface Recording {
  id: string;
  sessionId: string;
  kind: 'upload' | 'link';
  filename: string | null;
  date: string;
  group: string;
}

/** Study material and class recordings (ADR 0011 §8). */
export function LibraryView() {
  use(browser('The library belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('lms.view');
  const { structure } = useStructure(tenant, allowed);
  const [subjectId, setSubjectId] = useState('');
  const [groupId, setGroupId] = useState('');
  const qs = new URLSearchParams({
    ...(subjectId ? { subjectId } : {}),
    ...(groupId ? { groupId } : {}),
  }).toString();
  const list = useResource<{ canAdd: boolean; materials: Material[] }>(
    tenant,
    allowed ? `/v1/materials${qs ? `?${qs}` : ''}` : null,
  );
  const recs = useResource<{ available: boolean; recordings: Recording[] }>(
    tenant,
    allowed && subjectId ? `/v1/library/recordings?${qs}` : null,
  );
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [addSubject, setAddSubject] = useState('');
  const [addGroup, setAddGroup] = useState('');
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;
  const subjects = (structure?.subjects ?? []).map((s) => ({ value: s.id, label: s.name }));

  const add = (e: FormEvent) => {
    e.preventDefault();
    void run(
      async () => {
        const fileId = file ? (await uploadFor(tenant, 'material', file)).fileId : undefined;
        return regionApi(tenant, '/v1/materials', {
          method: 'POST',
          body: {
            subjectId: addSubject,
            groupId: addGroup || null,
            title,
            description: description || null,
            url: fileId ? undefined : url,
            fileId,
          },
        });
      },
      t('library.added'),
      async () => {
        setTitle('');
        setDescription('');
        setUrl('');
        setFile(null);
        await list.reload();
      },
    );
  };
  const play = (r: Recording) =>
    void run(
      () =>
        regionApi<{ recording: { url: string } | null }>(
          tenant,
          `/v1/attendance/sessions/${r.sessionId}/recording`,
        ),
      undefined,
      (x) => x.recording && window.open(x.recording.url, '_blank', 'noopener'),
    );

  return (
    <PageShell title={t('library.title')}>
      <p>
        <Link href="/homework">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('library.title')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">{notice && <Alert tone="success">{notice}</Alert>}</div>
      {error && <Alert tone="error">{error}</Alert>}
      {allowed && (
        <>
          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
            <SelectField
              label={t('hw.subject')}
              value={subjectId}
              onChange={(e) => setSubjectId(e.target.value)}
              options={[{ value: '', label: t('library.allSubjects') }, ...subjects]}
            />
            <SelectField
              label={t('hw.group')}
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              options={[{ value: '', label: t('library.allGroups') }, ...groupOptions(structure)]}
            />
          </div>
          <h2 style={{ fontSize: 20 }}>{t('library.materials')}</h2>
          {list.data && !list.data.materials.length && <p>{t('library.none')}</p>}
          <ul style={{ listStyle: 'none', padding: 0 }}>
            {list.data?.materials.map((m) => (
              <li
                key={m.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                <strong>{m.title}</strong>
                <br />
                <small>
                  {m.subject}
                  {m.group ? ` · ${m.group}` : ''} · {when(m.createdAt)}
                  {m.author ? ` · ${m.author}` : ''}
                </small>
                {m.description && <p style={{ margin: '4px 0' }}>{m.description}</p>}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {m.file && (
                    <Button
                      variant="secondary"
                      onClick={() => void run(() => openFile(tenant, m.file!.id))}
                    >
                      {t('library.open')} {m.file.filename} ({bytes(m.file.size)})
                    </Button>
                  )}
                  {m.url && (
                    <a href={m.url} target="_blank" rel="noopener noreferrer">
                      {t('library.openLink')}
                    </a>
                  )}
                  {m.canManage && (
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () =>
                            regionApi(tenant, `/v1/materials/${m.id}/archive`, { method: 'POST' }),
                          t('library.archived'),
                          list.reload,
                        )
                      }
                    >
                      {t('library.archive')}
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          <h2 style={{ fontSize: 20 }}>{t('library.recordings')}</h2>
          {!subjectId ? (
            <p>{t('library.pickSubject')}</p>
          ) : recs.data && !recs.data.available ? (
            <p>{t('library.noRecordingsPlan')}</p>
          ) : recs.data && !recs.data.recordings.length ? (
            <p>{t('library.noRecordings')}</p>
          ) : (
            <ul>
              {recs.data?.recordings.map((r) => (
                <li key={r.id}>
                  {r.date} · {r.group} {r.filename ? `· ${r.filename}` : ''}{' '}
                  <Button variant="secondary" disabled={busy} onClick={() => play(r)}>
                    {t('library.play')}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {list.data?.canAdd && (
        <Card title={t('library.add')}>
          <form onSubmit={add}>
            <SelectField
              label={t('hw.subject')}
              value={addSubject}
              onChange={(e) => setAddSubject(e.target.value)}
              required
              options={[{ value: '', label: t('common.choose') }, ...subjects]}
            />
            <SelectField
              label={t('library.forGroup')}
              value={addGroup}
              onChange={(e) => setAddGroup(e.target.value)}
              options={[{ value: '', label: t('library.allGroups') }, ...groupOptions(structure)]}
            />
            <TextField
              label={t('library.titleField')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
              maxLength={200}
            />
            <TextAreaField
              label={t('library.description')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={2000}
              rows={3}
            />
            <div style={{ marginBottom: 16 }}>
              <label style={{ fontWeight: 600, display: 'block' }}>
                {t('library.file')}
                <input
                  type="file"
                  onChange={(e) => setFile(e.target.files?.[0] ?? null)}
                  style={{ display: 'block', marginTop: 4 }}
                />
              </label>
            </div>
            {!file && (
              <TextField
                label={t('library.link')}
                hint={t('library.linkHint')}
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                pattern="https://.*"
              />
            )}
            <Button type="submit" disabled={busy || (!file && !url)}>
              {t('library.addIt')}
            </Button>
          </form>
        </Card>
      )}
    </PageShell>
  );
}
