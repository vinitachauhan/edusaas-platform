'use client';

import Link from 'next/link';
import { type FormEvent, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { describeError } from '../../lib/errors';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { publicApi, uploadAttachment, useTenant } from '../../lib/use-tenant';

export interface ArticleHit {
  slug: string;
  title: string;
  summary: string;
  category: string;
}
interface RequestRow {
  id: string;
  number: string;
  subject: string;
  status: string;
  requester_name: string;
  created_at: string;
  updated_at: string;
  canRate: boolean;
}
export interface Attachment {
  key: string;
  name: string;
  size: number;
  contentType: string;
}

export const CATEGORIES = [
  'how_to',
  'account',
  'billing',
  'configuration',
  'data_fix',
  'bug',
  'other',
] as const;
export const ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,application/pdf,text/plain,text/csv,.docx,.xlsx,.doc,.xls';
export const requestStatus = (s: string) => t(`help.status.${s}` as MessageKey);
export const categoryLabel = (c: string) => t(`support.category.${c}` as MessageKey);
const date = (v: string) => new Date(v).toLocaleDateString();

/** Picks files and uploads each to the organisation's region before the request is sent. */
export function AttachmentPicker({
  tenant,
  value,
  onChange,
  onError,
}: {
  tenant: CurrentTenant;
  value: Attachment[];
  onChange: (a: Attachment[]) => void;
  onError: (e: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const pick = async (files: FileList | null) => {
    if (!files?.length) return;
    setBusy(true);
    const added: Attachment[] = [];
    try {
      for (const f of Array.from(files).slice(0, 5 - value.length)) {
        if (f.size > 10 * 1024 * 1024) throw new Error(t('help.attach.tooBig', { name: f.name }));
        added.push(await uploadAttachment(tenant, f));
      }
    } catch (e) {
      onError(e instanceof Error && !('status' in e) ? e.message : describeError(e));
    } finally {
      setBusy(false);
      if (added.length) onChange([...value, ...added]);
    }
  };
  return (
    <div style={{ marginBottom: 16 }}>
      <label style={{ display: 'block', fontWeight: 600 }}>
        {t('help.attach')}
        <span
          style={{
            display: 'block',
            fontWeight: 400,
            fontSize: 14,
            color: 'var(--eds-color-text-muted)',
          }}
        >
          {t('help.attach.hint')}
        </span>
        <input
          type="file"
          multiple
          accept={ACCEPT}
          disabled={busy || value.length >= 5}
          onChange={(e) => void pick(e.target.files).then(() => (e.target.value = ''))}
        />
      </label>
      {busy && <p role="status">{t('help.attach.uploading')}</p>}
      {value.length > 0 && (
        <ul>
          {value.map((a) => (
            <li key={a.key}>
              {a.name} ({Math.ceil(a.size / 1024)} KB){' '}
              <Button
                variant="secondary"
                onClick={() => onChange(value.filter((x) => x.key !== a.key))}
                aria-label={t('help.attach.remove', { name: a.name })}
              >
                {t('common.remove')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Help (ADR 0006 §2, §7): search help articles, then ask EduSaaS support. Signed-out
 * visitors see the public articles only.
 */
export function HelpView() {
  use(browser('Help reads the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant({ optional: true });
  const signedIn = !!tenant && !!info;
  const [q, setQ] = useState('');
  const [category, setCategory] = useState('');
  const [categories, setCategories] = useState<Array<{ category: string; articles: number }>>([]);
  const [hits, setHits] = useState<ArticleHit[] | null>(null);
  const [requests, setRequests] = useState<RequestRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  const kb = useCallback(
    <T,>(path: string) =>
      tenant && info
        ? regionApi<T>(tenant, `/v1/support/kb${path}`)
        : publicApi<T>(`/v1/public/kb${path}`),
    [tenant, info],
  );
  const search = useCallback(
    (query: string, cat: string) => {
      const qs = new URLSearchParams();
      if (query.trim()) qs.set('q', query.trim());
      if (cat) qs.set('category', cat);
      return kb<ArticleHit[]>(`/search?${qs}`)
        .then(setHits)
        .catch((e: unknown) => setError(describeError(e)));
    },
    [kb],
  );
  const loadRequests = useCallback(() => {
    if (!tenant || !can('support.contact')) return Promise.resolve();
    return regionApi<RequestRow[]>(tenant, '/v1/support/tickets')
      .then(setRequests)
      .catch((e: unknown) => setError(describeError(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant, info]);

  // Wait for the tenant check so signed-in people get their organisation's articles.
  const ready = !tenant || !!info || !!tenantError;
  useEffect(() => {
    if (!ready) return;
    kb<Array<{ category: string; articles: number }>>('/categories')
      .then(setCategories)
      .catch(() => undefined);
    void search('', '');
    void loadRequests();
  }, [ready, kb, search, loadRequests]);

  const submitSearch = (e: FormEvent) => {
    e.preventDefault();
    void search(q, category);
  };

  return (
    <PageShell title={t('help.title')}>
      <h1 style={{ fontSize: 26 }}>{t('help.title')}</h1>
      {error && <Alert tone="error">{error}</Alert>}
      {notice && <Alert tone="success">{notice}</Alert>}
      <form
        role="search"
        onSubmit={submitSearch}
        style={{ display: 'flex', gap: 16, alignItems: 'end', flexWrap: 'wrap' }}
      >
        <div style={{ flex: '1 1 280px' }}>
          <TextField
            label={t('help.search')}
            type="search"
            maxLength={200}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
        {categories.length > 0 && (
          <SelectField
            label={t('help.category')}
            value={category}
            onChange={(e) => {
              setCategory(e.target.value);
              void search(q, e.target.value);
            }}
            options={[
              { value: '', label: t('help.allTopics') },
              ...categories.map((c) => ({
                value: c.category,
                label: `${c.category.replace(/_/g, ' ')} (${c.articles})`,
              })),
            ]}
          />
        )}
        <div style={{ marginBottom: 16 }}>
          <Button type="submit">{t('help.searchButton')}</Button>
        </div>
      </form>
      <section aria-live="polite">
        {hits && hits.length === 0 && <p>{t('help.noArticles')}</p>}
        {hits && hits.length > 0 && (
          <ul style={{ paddingLeft: 20 }}>
            {hits.map((h) => (
              <li key={h.slug} style={{ marginBottom: 8 }}>
                <Link href={`/help/article?slug=${h.slug}`}>{h.title}</Link>
                {h.summary && (
                  <div style={{ color: 'var(--eds-color-text-muted)' }}>{h.summary}</div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {!signedIn && (
        <Card title={t('help.contact')}>
          <p style={{ margin: 0 }}>
            {t('help.signInToAsk')} <Link href="/sign-in">{t('common.signIn')}</Link>
          </p>
        </Card>
      )}
      {signedIn && !can('support.contact') && (
        <Card title={t('help.contact')}>
          <p style={{ margin: 0 }}>{t('help.askAdmin')}</p>
        </Card>
      )}
      {signedIn && tenant && can('support.contact') && (
        <>
          {asking ? (
            <NewRequest
              tenant={tenant}
              onCancel={() => setAsking(false)}
              onSent={(n) => {
                setAsking(false);
                setNotice(t('help.sent', { number: n }));
                void loadRequests();
              }}
            />
          ) : (
            <Card title={t('help.contact')}>
              <p style={{ marginTop: 0 }}>{t('help.contact.hint')}</p>
              <Button onClick={() => setAsking(true)}>{t('help.ask')}</Button>
            </Card>
          )}
          <Card title={t('help.myRequests')}>
            {!requests ? (
              <p>{t('common.loading')}</p>
            ) : requests.length === 0 ? (
              <p>{t('help.noRequests')}</p>
            ) : (
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{t('help.number')}</th>
                    <th scope="col">{t('help.subject')}</th>
                    <th scope="col">{t('help.statusLabel')}</th>
                    <th scope="col">{t('help.updated')}</th>
                  </tr>
                </thead>
                <tbody>
                  {requests.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <Link href={`/help/request?id=${r.id}`}>{r.number}</Link>
                      </td>
                      <td>
                        {r.subject}
                        <br />
                        <small>{r.requester_name}</small>
                      </td>
                      <td>
                        {requestStatus(r.status)}
                        {r.canRate && ` · ${t('help.rateNow')}`}
                      </td>
                      <td>{date(r.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
      <nav style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
        <Link href="/status">{t('help.statusPage')}</Link>
        {signedIn && <Link href="/home">{t('common.back')}</Link>}
      </nav>
    </PageShell>
  );
}

function NewRequest({
  tenant,
  onCancel,
  onSent,
}: {
  tenant: CurrentTenant;
  onCancel: () => void;
  onSent: (number: string) => void;
}) {
  const [f, setF] = useState({ subject: '', body: '', category: 'how_to', priority: 'P3' });
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [suggest, setSuggest] = useState<ArticleHit[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Suggest articles from the subject before the person sends the request.
  useEffect(() => {
    if (f.subject.trim().length < 4) return;
    const timer = setTimeout(() => {
      regionApi<ArticleHit[]>(
        tenant,
        `/v1/support/kb/search?q=${encodeURIComponent(f.subject.trim())}`,
      )
        .then((r) => setSuggest(r.slice(0, 3)))
        .catch(() => undefined);
    }, 400);
    return () => clearTimeout(timer);
  }, [tenant, f.subject]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    regionApi<{ number: string }>(tenant, '/v1/support/tickets', { body: { ...f, attachments } })
      .then((r) => onSent(r.number))
      .catch((err: unknown) => setError(describeError(err)))
      .finally(() => setBusy(false));
  };

  return (
    <Card title={t('help.ask')}>
      {error && <Alert tone="error">{error}</Alert>}
      <form onSubmit={submit}>
        <TextField
          label={t('help.subject')}
          required
          maxLength={200}
          value={f.subject}
          onChange={(e) => setF({ ...f, subject: e.target.value })}
        />
        {f.subject.trim().length >= 4 && suggest.length > 0 && (
          <Alert>
            {t('help.mightHelp')}
            <ul style={{ margin: '4px 0 0' }}>
              {suggest.map((s) => (
                <li key={s.slug}>
                  <Link href={`/help/article?slug=${s.slug}`} target="_blank">
                    {s.title}
                  </Link>
                </li>
              ))}
            </ul>
          </Alert>
        )}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
            gap: '0 16px',
          }}
        >
          <SelectField
            label={t('help.requestCategory')}
            value={f.category}
            onChange={(e) => setF({ ...f, category: e.target.value })}
            options={CATEGORIES.map((c) => ({ value: c, label: categoryLabel(c) }))}
          />
          <SelectField
            label={t('help.urgency')}
            hint={t('help.urgency.hint')}
            value={f.priority}
            onChange={(e) => setF({ ...f, priority: e.target.value })}
            options={(['P2', 'P3', 'P4'] as const).map((p) => ({
              value: p,
              label: t(`help.urgency.${p}` as MessageKey),
            }))}
          />
        </div>
        <label style={{ display: 'block', marginBottom: 16, fontWeight: 600 }}>
          {t('help.describe')}
          <span
            style={{
              display: 'block',
              fontWeight: 400,
              fontSize: 14,
              color: 'var(--eds-color-text-muted)',
            }}
          >
            {t('help.describe.hint')}
          </span>
          <textarea
            required
            rows={6}
            maxLength={20000}
            value={f.body}
            onChange={(e) => setF({ ...f, body: e.target.value })}
            style={{ display: 'block', width: '100%' }}
          />
        </label>
        <AttachmentPicker
          tenant={tenant}
          value={attachments}
          onChange={setAttachments}
          onError={setError}
        />
        <div style={{ display: 'flex', gap: 8 }}>
          <Button type="submit" disabled={busy || !f.subject.trim() || !f.body.trim()}>
            {t('help.send')}
          </Button>
          <Button variant="secondary" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
