'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { leaveLabel, type LeaveRequestRow } from '../../../lib/hr';
import { dateText, useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

type Row = LeaveRequestRow & {
  staffId: string;
  name: string;
  paid: boolean;
  requestedAt: string;
  canDecide: boolean;
};

const STATUSES = ['pending', 'approved', 'rejected', 'cancelled'] as const;

/** Leave requests for staff in the caller's scope (ADR 0013 §2). */
export function LeaveView() {
  use(browser('Leave belongs to the organisation open in this tab.'));
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const allowed = !!info && can('hr.leave.approve') && hasModule('hr');
  const [status, setStatus] = useState<(typeof STATUSES)[number]>('pending');
  const list = useResource<{ requests: Row[] }>(
    tenant,
    allowed ? `/v1/hr/leave/requests?status=${status}` : null,
  );
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [cover, setCover] = useState(false);
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const decide = (r: Row, action: 'approve' | 'reject' | 'cancel') =>
    void run(
      () =>
        regionApi<{ lessonsAffected?: number }>(tenant, `/v1/hr/leave/requests/${r.id}/${action}`, {
          method: 'POST',
          body: action === 'cancel' ? undefined : { note: notes[r.id] || undefined },
        }),
      undefined,
      () => list.reload(),
    ).then((res) => {
      if (res && action === 'approve' && res.lessonsAffected) setCover(true);
    });

  return (
    <PageShell title={t('hr.leaveTitle')}>
      <p>
        <Link href="/hr">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('hr.leaveTitle')}</h1>
      {(tenantError || list.error) && <Alert tone="error">{tenantError ?? list.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
        {cover && (
          <Alert tone="info">
            <Link href="/timetable/substitutions">{t('hr.cover')}</Link>
          </Alert>
        )}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {allowed && (
        <Card>
          <SelectField
            label={t('hr.show')}
            value={status}
            onChange={(e) => setStatus(e.target.value as (typeof STATUSES)[number])}
            options={STATUSES.map((s) => ({ value: s, label: leaveLabel(s) }))}
          />
          {list.data && !list.data.requests.length && <p>{t('hr.noPending')}</p>}
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {list.data?.requests.map((r) => (
              <li
                key={r.id}
                style={{ padding: '12px 0', borderBottom: '1px solid var(--eds-color-border)' }}
              >
                <h2 style={{ fontSize: 18, margin: '0 0 4px' }}>{r.name}</h2>
                <p style={{ margin: '0 0 8px' }}>
                  {r.type}
                  {!r.paid && ` (${t('hr.unpaid')})`}: {dateText(r.startsOn)}
                  {r.endsOn !== r.startsOn && ` – ${dateText(r.endsOn)}`} · {r.days}{' '}
                  {t('hr.days').toLowerCase()} · {leaveLabel(r.status)}
                  {r.reason && (
                    <>
                      <br />
                      {r.reason}
                    </>
                  )}
                  {r.decisionNote && (
                    <>
                      <br />
                      {r.decisionNote}
                    </>
                  )}
                </p>
                {r.status === 'pending' && !r.canDecide && <p>{t('hr.ownRequest')}</p>}
                {r.canDecide && (
                  <>
                    <TextField
                      label={t('hr.decisionNote')}
                      value={notes[r.id] ?? ''}
                      maxLength={300}
                      onChange={(e) => setNotes({ ...notes, [r.id]: e.target.value })}
                    />
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <Button disabled={busy} onClick={() => decide(r, 'approve')}>
                        {t('hr.approve')}
                      </Button>
                      <Button
                        variant="danger"
                        disabled={busy || !notes[r.id]}
                        onClick={() => decide(r, 'reject')}
                      >
                        {t('hr.reject')}
                      </Button>
                    </div>
                  </>
                )}
                {r.status === 'approved' && (
                  <Button variant="secondary" disabled={busy} onClick={() => decide(r, 'cancel')}>
                    {t('hr.cancel')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </PageShell>
  );
}
