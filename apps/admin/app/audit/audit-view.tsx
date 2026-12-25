'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { when } from '../../lib/staff';

interface Entry {
  seq: number;
  at: string;
  actor: string | null;
  action: string;
  target: { type: string; id: string } | null;
  tenantId: string | null;
  metadata: Record<string, unknown>;
}
interface Filters {
  action: string;
  tenantId: string;
}

/** The platform audit log: newest first, one hash chain. */
export function AuditView() {
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [filters, setFilters] = useState<Filters>({ action: '', tenantId: '' });
  const [notice, setNotice] = useState<{ tone: 'success' | 'error'; text: string } | null>(null);

  const load = useCallback((f: Filters, before?: number) => {
    const qs = new URLSearchParams(
      Object.entries({ ...f, before: before ? String(before) : '' }).filter(([, v]) => v),
    );
    return cp<{ entries: Entry[]; nextBefore: number | null }>(`/v1/audit?${qs}`)
      .then((r) => {
        setEntries((prev) => (before ? [...prev, ...r.entries] : r.entries));
        setNext(r.nextBefore);
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));
  }, []);

  useEffect(() => {
    void load({ action: '', tenantId: '' });
  }, [load]);

  const search = (e: FormEvent) => {
    e.preventDefault();
    void load(filters);
  };
  const verify = () =>
    cp<{ intact: boolean; firstBrokenSeq: number | null }>('/v1/audit/verify')
      .then((r) =>
        setNotice(
          r.intact
            ? { tone: 'success', text: t('admin.audit.intact') }
            : { tone: 'error', text: t('admin.audit.broken', { seq: r.firstBrokenSeq ?? 0 }) },
        ),
      )
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));

  return (
    <>
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      <form
        onSubmit={search}
        role="search"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
          gap: 12,
          alignItems: 'end',
        }}
      >
        <TextField
          label={t('admin.audit.action')}
          value={filters.action}
          onChange={(e) => setFilters({ ...filters, action: e.target.value })}
        />
        <TextField
          label={t('admin.imp.tenantId')}
          value={filters.tenantId}
          onChange={(e) => setFilters({ ...filters, tenantId: e.target.value })}
        />
        <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
          <Button type="submit">{t('admin.tenants.search')}</Button>
          <Button variant="secondary" onClick={() => void verify()}>
            {t('admin.audit.verify')}
          </Button>
        </div>
      </form>
      <table className="eds-table">
        <thead>
          <tr>
            <th scope="col">#</th>
            <th scope="col">{t('admin.audit.when')}</th>
            <th scope="col">{t('admin.audit.actor')}</th>
            <th scope="col">{t('admin.audit.action')}</th>
            <th scope="col">{t('admin.audit.target')}</th>
            <th scope="col">{t('admin.audit.details')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={e.seq}>
              <td>{e.seq}</td>
              <td>{when(e.at)}</td>
              <td>{e.actor ?? '—'}</td>
              <td>
                <code>{e.action}</code>
              </td>
              <td>{e.target ? `${e.target.type} ${e.target.id.slice(0, 8)}` : '—'}</td>
              <td>
                <code style={{ fontSize: 12, wordBreak: 'break-word' }}>
                  {JSON.stringify(e.metadata)}
                </code>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {next && (
        <Button
          variant="secondary"
          style={{ marginTop: 12 }}
          onClick={() => void load(filters, next)}
        >
          {t('admin.audit.older')}
        </Button>
      )}
    </>
  );
}
