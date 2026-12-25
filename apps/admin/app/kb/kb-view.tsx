'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { when } from '../../lib/staff';

interface Row {
  id: string;
  slug: string;
  title: string;
  category: string;
  audience: 'public' | 'tenant' | 'internal';
  status: 'draft' | 'published' | 'archived';
  helpful_yes: number;
  helpful_no: number;
  updated_at: string;
  published_at: string | null;
}
interface Article extends Row {
  summary: string;
  body: string;
  html: string;
}

const blank = {
  slug: '',
  title: '',
  summary: '',
  body: '',
  category: 'getting_started',
  audience: 'tenant' as Row['audience'],
};

/**
 * Knowledge base (ADR 0006 §7). The preview HTML comes from the server's Markdown renderer,
 * which escapes raw HTML and allows only http(s)/mailto links, so it is safe to insert.
 */
export function KbView() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [edit, setEdit] = useState<{
    id: string | null;
    status: Row['status'] | null;
    f: typeof blank;
  } | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      cp<Row[]>('/v1/kb/articles')
        .then(setRows)
        .catch((e: unknown) => setError(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const open = (id: string | null) => {
    setPreview(null);
    setNotice(null);
    if (!id) return setEdit({ id: null, status: null, f: blank });
    cp<Article>(`/v1/kb/articles/${id}`)
      .then((a) =>
        setEdit({
          id: a.id,
          status: a.status,
          f: {
            slug: a.slug,
            title: a.title,
            summary: a.summary,
            body: a.body,
            category: a.category,
            audience: a.audience,
          },
        }),
      )
      .catch((e: unknown) => setError(describeError(e)));
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!edit) return;
    cp<Article>(edit.id ? `/v1/kb/articles/${edit.id}` : '/v1/kb/articles', {
      method: edit.id ? 'PUT' : 'POST',
      body: edit.f,
    })
      .then((a) => {
        setEdit({ ...edit, id: a.id, status: a.status });
        setError(null);
        setNotice(t('admin.saved'));
        return load();
      })
      .catch((err: unknown) => setError(describeError(err)));
  };
  const setStatus = (status: Row['status']) => {
    if (!edit?.id) return;
    cp<Article>(`/v1/kb/articles/${edit.id}/status`, { body: { status } })
      .then((a) => {
        setEdit({ ...edit, status: a.status });
        setNotice(t(`admin.kb.status.${status}` as MessageKey));
        return load();
      })
      .catch((err: unknown) => setError(describeError(err)));
  };
  const showPreview = () => {
    if (!edit) return;
    cp<{ html: string }>('/v1/kb/preview', { body: { body: edit.f.body } })
      .then((r) => setPreview(r.html))
      .catch((err: unknown) => setError(describeError(err)));
  };
  const field = (k: 'slug' | 'title' | 'summary' | 'category') => ({
    value: edit?.f[k] ?? '',
    onChange: (e: { target: { value: string } }) =>
      edit && setEdit({ ...edit, f: { ...edit.f, [k]: e.target.value } }),
  });

  return (
    <>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      {edit ? (
        <Card title={edit.id ? t('admin.kb.edit') : t('admin.kb.new')}>
          {edit.status && (
            <p style={{ marginTop: 0 }}>
              {t('admin.kb.currently', {
                status: t(`admin.kb.state.${edit.status}` as MessageKey),
              })}
            </p>
          )}
          <form onSubmit={save}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: '0 16px',
              }}
            >
              <TextField label={t('admin.kb.title')} required maxLength={200} {...field('title')} />
              <TextField
                label={t('admin.kb.slug')}
                hint={t('admin.kb.slug.hint')}
                required
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                maxLength={120}
                {...field('slug')}
              />
              <TextField
                label={t('admin.kb.category')}
                hint={t('admin.kb.category.hint')}
                required
                pattern="[a-z][a-z0-9_]{1,40}"
                {...field('category')}
              />
              <SelectField
                label={t('admin.kb.audience')}
                value={edit.f.audience}
                onChange={(e) =>
                  setEdit({
                    ...edit,
                    f: { ...edit.f, audience: e.target.value as Row['audience'] },
                  })
                }
                options={(['public', 'tenant', 'internal'] as const).map((a) => ({
                  value: a,
                  label: t(`admin.kb.audience.${a}` as MessageKey),
                }))}
              />
            </div>
            <TextField label={t('admin.kb.summary')} maxLength={500} {...field('summary')} />
            <label style={{ display: 'block', marginBottom: 16 }}>
              {t('admin.kb.body')}
              <span
                style={{ display: 'block', fontSize: 14, color: 'var(--eds-color-text-muted)' }}
              >
                {t('admin.kb.body.hint')}
              </span>
              <textarea
                required
                rows={16}
                maxLength={100000}
                value={edit.f.body}
                onChange={(e) => setEdit({ ...edit, f: { ...edit.f, body: e.target.value } })}
                style={{ display: 'block', width: '100%', fontFamily: 'monospace' }}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button type="submit">{t('common.save')}</Button>
              <Button variant="secondary" onClick={showPreview} disabled={!edit.f.body.trim()}>
                {t('admin.kb.preview')}
              </Button>
              {edit.id && edit.status !== 'published' && (
                <Button variant="secondary" onClick={() => setStatus('published')}>
                  {t('admin.kb.publish')}
                </Button>
              )}
              {edit.id && edit.status === 'published' && (
                <Button variant="secondary" onClick={() => setStatus('draft')}>
                  {t('admin.kb.unpublish')}
                </Button>
              )}
              {edit.id && edit.status !== 'archived' && (
                <Button variant="danger" onClick={() => setStatus('archived')}>
                  {t('admin.kb.archive')}
                </Button>
              )}
              <Button
                variant="secondary"
                onClick={() => {
                  setEdit(null);
                  setPreview(null);
                }}
              >
                {t('common.close')}
              </Button>
            </div>
          </form>
          {preview !== null && (
            <section
              aria-label={t('admin.kb.preview')}
              style={{ borderTop: '1px solid var(--eds-color-border)', marginTop: 16 }}
            >
              <h2 style={{ fontSize: 20 }}>{edit.f.title}</h2>
              <div dangerouslySetInnerHTML={{ __html: preview }} />
            </section>
          )}
        </Card>
      ) : (
        <p>
          <Button onClick={() => open(null)}>{t('admin.kb.new')}</Button>
        </p>
      )}
      {rows && (
        <table className="eds-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.kb.title')}</th>
              <th scope="col">{t('admin.kb.category')}</th>
              <th scope="col">{t('admin.kb.audience')}</th>
              <th scope="col">{t('admin.kb.state')}</th>
              <th scope="col">{t('admin.kb.helpful')}</th>
              <th scope="col">{t('admin.kb.updated')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <button
                    type="button"
                    onClick={() => open(r.id)}
                    style={{
                      background: 'none',
                      border: 'none',
                      padding: 0,
                      color: 'var(--eds-color-primary)',
                      textDecoration: 'underline',
                      cursor: 'pointer',
                    }}
                  >
                    {r.title}
                  </button>
                  <br />
                  <small>/{r.slug}</small>
                </td>
                <td>{r.category}</td>
                <td>{t(`admin.kb.audience.${r.audience}` as MessageKey)}</td>
                <td>{t(`admin.kb.state.${r.status}` as MessageKey)}</td>
                <td>
                  {r.helpful_yes} / {r.helpful_no}
                </td>
                <td>{when(r.updated_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}
