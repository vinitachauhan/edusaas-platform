'use client';

import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { useAction } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import type { StudentRecord } from './student-profile';

/** Siblings: found through a shared parent, or linked by hand (ADR 0007 §4). */
export function StudentSiblings({
  tenant,
  s,
  onChanged,
}: {
  tenant: CurrentTenant;
  s: StudentRecord;
  onChanged: () => unknown;
}) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ id: string; fullName: string; group: string }[] | null>(
    null,
  );
  const [open, setOpen] = useState(false);
  const { notice, error, busy, run } = useAction();

  const search = (e: FormEvent) => {
    e.preventDefault();
    void run(() =>
      regionApi<{ students: { id: string; fullName: string; group: string }[] }>(
        tenant,
        `/v1/students?limit=20&q=${encodeURIComponent(q.trim())}`,
      ),
    ).then(
      (r) =>
        r &&
        setFound(r.students.filter((x) => x.id !== s.id && !s.siblings.some((y) => y.id === x.id))),
    );
  };
  const link = (id: string, name: string) =>
    run(
      () =>
        regionApi(tenant, `/v1/students/${s.id}/siblings`, {
          method: 'POST',
          body: { siblingId: id },
        }),
      t('student.siblingLinked', { name }),
      () => {
        setFound(null);
        setQ('');
        setOpen(false);
        return onChanged();
      },
    );
  const unlink = (id: string, name: string) =>
    run(
      () => regionApi(tenant, `/v1/students/${s.id}/siblings/${id}`, { method: 'DELETE' }),
      t('student.siblingUnlinked', { name }),
      onChanged,
    );

  return (
    <Card title={t('student.siblings')} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {s.siblings.length ? (
        <ul style={{ paddingInlineStart: 20 }}>
          {s.siblings.map((x) => (
            <li key={x.id} style={{ margin: '8px 0' }}>
              <Link href={`/students/view?id=${x.id}`}>{x.fullName}</Link> · {x.group} ·{' '}
              {x.via.includes('link') ? t('student.viaManual') : t('student.viaParent')}{' '}
              {s.can.manage && x.via.includes('link') && (
                <Button variant="secondary" onClick={() => void unlink(x.id, x.fullName)}>
                  {t('student.unlink')}
                  <span className="eds-sr-only"> {x.fullName}</span>
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('student.noSiblings')}</p>
      )}
      {s.can.manage && !open && (
        <Button variant="secondary" onClick={() => setOpen(true)}>
          {t('student.linkSibling')}
        </Button>
      )}
      {open && (
        <form onSubmit={search} role="search">
          <TextField
            label={t('students.search')}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            minLength={2}
            maxLength={100}
            required
          />
          <div style={{ display: 'flex', gap: 12 }}>
            <Button type="submit" disabled={busy}>
              {t('students.find')}
            </Button>
            <Button variant="secondary" onClick={() => setOpen(false)}>
              {t('common.cancel')}
            </Button>
          </div>
          {found &&
            (found.length ? (
              <ul style={{ paddingInlineStart: 20 }}>
                {found.map((x) => (
                  <li key={x.id} style={{ margin: '8px 0' }}>
                    {x.fullName} · {x.group}{' '}
                    <Button onClick={() => void link(x.id, x.fullName)} disabled={busy}>
                      {t('student.link')}
                      <span className="eds-sr-only"> {x.fullName}</span>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t('student.noMatches')}</p>
            ))}
        </form>
      )}
    </Card>
  );
}
