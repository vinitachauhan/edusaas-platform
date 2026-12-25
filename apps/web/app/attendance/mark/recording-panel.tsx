'use client';

import { useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { uploadFile, useAction, useResource } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

interface RecordingView {
  recordingStatus: 'none' | 'pending' | 'ready';
  recording: {
    id: string;
    kind: 'link' | 'upload';
    url: string;
    filename: string | null;
    sizeBytes: number | null;
  } | null;
}

/** The lesson's recording (ADR 0008 §8): to follow, a link, or an uploaded file. */
export function RecordingPanel({
  tenant,
  sessionId,
  status,
  onChange,
}: {
  tenant: CurrentTenant;
  sessionId: string;
  status: 'none' | 'pending' | 'ready';
  onChange: () => void;
}) {
  const view = useResource<RecordingView>(tenant, `/v1/attendance/sessions/${sessionId}/recording`);
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const { notice, error, busy, run } = useAction();
  const base = `/v1/attendance/sessions/${sessionId}`;
  const done = async () => {
    await view.reload();
    onChange();
  };
  const current = view.data?.recordingStatus ?? status;

  return (
    <Card title={t('rec.title')}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || view.error) && <Alert tone="error">{error ?? view.error}</Alert>}
      <p>{t(`rec.status.${current}`)}</p>
      {view.data?.recording && (
        <p>
          <a href={view.data.recording.url} target="_blank" rel="noreferrer noopener">
            {view.data.recording.kind === 'link'
              ? t('rec.openLink')
              : t('rec.play', { name: view.data.recording.filename ?? '' })}
          </a>{' '}
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void run(
                () => regionApi(tenant, `${base}/recording`, { method: 'DELETE' }),
                t('rec.removed'),
                done,
              )
            }
          >
            {t('common.remove')}
          </Button>
        </p>
      )}
      {current !== 'ready' && (
        <p>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  regionApi(tenant, base, {
                    method: 'PATCH',
                    body: { recordingPending: current !== 'pending' },
                  }),
                current === 'pending' ? t('rec.pendingCleared') : t('rec.pendingSet'),
                done,
              )
            }
          >
            {current === 'pending' ? t('rec.clearPending') : t('rec.markPending')}
          </Button>
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void run(
            () => regionApi(tenant, `${base}/recording/link`, { method: 'POST', body: { url } }),
            t('rec.attached'),
            async () => {
              setUrl('');
              await done();
            },
          );
        }}
      >
        <TextField
          label={t('rec.link')}
          hint={t('rec.linkHint')}
          type="url"
          value={url}
          required
          onChange={(e) => setUrl(e.target.value)}
        />
        <Button type="submit" disabled={busy}>
          {t('rec.attachLink')}
        </Button>
      </form>
      <form
        style={{ marginTop: 16 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (!file) return;
          void run(
            () => uploadFile(tenant, `${base}/recording/upload`, file),
            t('rec.uploaded'),
            done,
          );
        }}
      >
        <label style={{ display: 'grid', gap: 4, marginBottom: 12 }}>
          <span style={{ fontWeight: 600 }}>{t('rec.file')}</span>
          <span style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>
            {t('rec.fileHint')}
          </span>
          <input
            type="file"
            accept="video/*,audio/*"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>
        <Button type="submit" disabled={busy || !file}>
          {t('rec.upload')}
        </Button>
      </form>
    </Card>
  );
}
