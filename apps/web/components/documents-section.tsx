'use client';

import { type FormEvent, useRef, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { uploadFile, useAction } from '../lib/org';
import { categoryOptions, categoryText, fileSize } from '../lib/people';
import { type CurrentTenant, regionApi } from '../lib/tenant';

export interface DocumentRow {
  id: string;
  category: string;
  title: string | null;
  filename: string;
  contentType: string;
  size: number;
  uploadedAt: string;
}

const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp';

/**
 * Documents on a student or staff record (ADR 0007 §5). Files open through a
 * 5-minute link the API signs after checking access; every opening is audited.
 */
export function DocumentsSection({
  tenant,
  owner,
  documents,
  canManage,
  onChanged,
}: {
  tenant: CurrentTenant;
  /** `students/<id>` or `staff/<id>`. */
  owner: string;
  documents: DocumentRow[];
  canManage: boolean;
  onChanged: () => unknown;
}) {
  const [category, setCategory] = useState('other');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { notice, error, busy, run } = useAction();

  const upload = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    const q = new URLSearchParams({ category });
    if (title.trim()) q.set('title', title.trim());
    void run(
      () => uploadFile(tenant, `/v1/${owner}/documents?${q.toString()}`, file),
      t('docs.uploaded', { name: file.name }),
      () => {
        setTitle('');
        setFile(null);
        if (input.current) input.current.value = '';
        return onChanged();
      },
    );
  };
  const open = (d: DocumentRow) =>
    run(() => regionApi<{ url: string }>(tenant, `/v1/documents/${d.id}/url`)).then((r) => {
      if (r) window.open(r.url, '_blank', 'noopener');
    });
  const remove = (d: DocumentRow) => {
    if (!window.confirm(t('docs.confirmDelete', { name: d.title ?? d.filename }))) return;
    void run(
      () => regionApi(tenant, `/v1/documents/${d.id}`, { method: 'DELETE' }),
      t('docs.deleted'),
      onChanged,
    );
  };

  return (
    <Card title={t('docs.title')} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {documents.length ? (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('docs.name')}</th>
              <th scope="col">{t('docs.category')}</th>
              <th scope="col">{t('docs.size')}</th>
              <th scope="col">{t('docs.uploadedAt')}</th>
              <th scope="col">
                <span className="eds-sr-only">{t('common.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {documents.map((d) => (
              <tr key={d.id}>
                <td>{d.title ?? d.filename}</td>
                <td>{categoryText(d.category)}</td>
                <td>{fileSize(d.size)}</td>
                <td>{new Date(d.uploadedAt).toLocaleDateString()}</td>
                <td style={{ display: 'flex', gap: 8 }}>
                  <Button variant="secondary" onClick={() => void open(d)}>
                    {t('docs.open')}
                    <span className="eds-sr-only"> {d.title ?? d.filename}</span>
                  </Button>
                  {canManage && (
                    <Button variant="danger" onClick={() => remove(d)}>
                      {t('common.delete')}
                      <span className="eds-sr-only"> {d.title ?? d.filename}</span>
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p>{t('docs.none')}</p>
      )}
      {canManage && (
        <form onSubmit={upload} style={{ marginTop: 16 }}>
          <h3>{t('docs.upload')}</h3>
          <SelectField
            label={t('docs.category')}
            value={category}
            options={categoryOptions()}
            onChange={(e) => setCategory(e.target.value)}
          />
          <TextField
            label={t('docs.titleField')}
            hint={t('common.optional')}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
          />
          <div style={{ display: 'grid', gap: 4, marginBottom: 16 }}>
            <label htmlFor={`${owner}-file`} style={{ fontWeight: 600 }}>
              {t('docs.file')}
            </label>
            <span
              id={`${owner}-file-hint`}
              style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}
            >
              {t('docs.fileHint')}
            </span>
            <input
              ref={input}
              id={`${owner}-file`}
              type="file"
              accept={ACCEPT}
              aria-describedby={`${owner}-file-hint`}
              required
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            />
          </div>
          <Button type="submit" disabled={busy || !file}>
            {t('docs.upload')}
          </Button>
        </form>
      )}
    </Card>
  );
}
