'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField } from '@edusaas/ui';
import { type Status, statusLabel } from '../../../lib/attendance';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface Change {
  id: string;
  kind: 'daily' | 'period';
  date: string;
  groupName: string;
  subjectName: string | null;
  periodName: string | null;
  reason: string;
  status: 'pending' | 'approved' | 'rejected';
  mine: boolean;
  canDecide: boolean;
  decisionNote: string | null;
  createdAt: string;
  items: { studentId: string; studentName: string | null; from: Status | null; to: Status }[];
}

/** Changes to locked registers: waiting for a decision, approved, refused (ADR 0008 §6). */
export function ChangesView() {
  use(browser('Registers belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('attendance.mark');
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>('pending');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const data = useResource<{ changes: Change[] }>(
    tenant,
    allowed ? `/v1/attendance/changes?status=${status}` : null,
  );
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const decide = (c: Change, d: 'approve' | 'reject') =>
    run(
      () =>
        regionApi(tenant, `/v1/attendance/changes/${c.id}/${d}`, {
          method: 'POST',
          body: { note: notes[c.id] || null },
        }),
      d === 'approve' ? t('changes.approved') : t('changes.rejected'),
      data.reload,
    );
  const what = (c: Change) =>
    c.kind === 'period'
      ? `${c.groupName} · ${c.subjectName ?? ''} · ${c.periodName ?? ''}`
      : c.groupName;

  return (
    <PageShell title={t('attendance.changes')}>
      <p>
        <Link href="/attendance">{t('attendance.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('attendance.changes')}</h1>
      <p>{t('changes.intro')}</p>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {allowed && (
        <SelectField
          label={t('changes.show')}
          value={status}
          onChange={(e) => setStatus(e.target.value as typeof status)}
          options={(['pending', 'approved', 'rejected'] as const).map((s) => ({
            value: s,
            label: t(`changes.status.${s}`),
          }))}
        />
      )}
      {data.data && !data.data.changes.length && <p>{t('changes.none')}</p>}
      {data.data?.changes.map((c) => (
        <Card key={c.id} title={`${what(c)} · ${dateText(c.date)}`}>
          <p>
            <strong>{t('changes.reason')}</strong> {c.reason}
            {c.mine && ` · ${t('changes.yours')}`}
          </p>
          <table className="eds-table">
            <thead>
              <tr>
                <th scope="col">{t('attendance.student')}</th>
                <th scope="col">{t('changes.from')}</th>
                <th scope="col">{t('changes.to')}</th>
              </tr>
            </thead>
            <tbody>
              {c.items.map((i) => (
                <tr key={i.studentId}>
                  <td>{i.studentName ?? '—'}</td>
                  <td>{statusLabel(i.from)}</td>
                  <td>{statusLabel(i.to)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {c.decisionNote && (
            <p>
              <strong>{t('changes.decisionNote')}</strong> {c.decisionNote}
            </p>
          )}
          {c.canDecide && (
            <div style={{ marginTop: 12 }}>
              <label style={{ display: 'grid', gap: 4, marginBottom: 12 }}>
                <span style={{ fontWeight: 600 }}>{t('changes.note')}</span>
                <input
                  type="text"
                  maxLength={500}
                  value={notes[c.id] ?? ''}
                  onChange={(e) => setNotes({ ...notes, [c.id]: e.target.value })}
                  style={{ font: 'inherit', minHeight: 44, padding: '4px 8px' }}
                />
              </label>
              <div style={{ display: 'flex', gap: 12 }}>
                <Button disabled={busy} onClick={() => void decide(c, 'approve')}>
                  {t('changes.approve')}
                  <span className="eds-sr-only"> {what(c)}</span>
                </Button>
                <Button variant="danger" disabled={busy} onClick={() => void decide(c, 'reject')}>
                  {t('changes.reject')}
                  <span className="eds-sr-only"> {what(c)}</span>
                </Button>
              </div>
            </div>
          )}
        </Card>
      ))}
    </PageShell>
  );
}
