'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell } from '@edusaas/ui';
import { type Status, statusLabel } from '../../lib/attendance';
import { dateText, useAction, useResource } from '../../lib/org';
import { regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';

interface Note {
  id: string;
  kind: string;
  params: Record<string, string>;
  at: string;
  read: boolean;
  link: string | null;
  title: string | null;
  text: string | null;
}

const LOCAL = ['attendance_alert', 'attendance_corrected', 'fee_reminder', 'fee_receipt'];

const text = (n: Note) => {
  if (!LOCAL.includes(n.kind)) return n.text ?? n.title ?? n.kind;
  const p = n.params;
  if (n.kind === 'fee_reminder')
    return t(p.overdue === 'yes' ? 'notes.feeOverdue' : 'notes.feeReminder', {
      student: p.student ?? '',
      title: p.title ?? '',
      amount: p.amount ?? '',
      date: dateText(p.dueOn),
    });
  if (n.kind === 'fee_receipt')
    return t('notes.feeReceipt', {
      student: p.student ?? '',
      amount: p.amount ?? '',
      receipt: p.receipt ?? '',
      date: dateText(p.date),
    });
  const where = p.period ? t('notes.inPeriod', { period: p.period, subject: p.subject ?? '' }) : '';
  return n.kind === 'attendance_alert'
    ? t('notes.alert', {
        student: p.student ?? '',
        status: statusLabel((p.status ?? 'absent') as Status),
        date: dateText(p.date),
        where,
      })
    : t('notes.corrected', {
        student: p.student ?? '',
        status: statusLabel((p.status ?? 'absent') as Status),
        date: dateText(p.date),
        where,
      });
};

/** Messages from the organisation in the app: alerts, notices, chats, homework and more. */
export function NotificationsView() {
  use(browser('Notifications belong to the organisation open in this tab.'));
  const { tenant, error: tenantError } = useTenant();
  const data = useResource<{ unread: number; notifications: Note[] }>(
    tenant,
    tenant ? '/v1/notifications/mine' : null,
  );
  const { error, busy, run } = useAction();
  if (!tenant) return null;

  return (
    <PageShell title={t('notes.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('notes.title')}</h1>
      {(tenantError || data.error || error) && (
        <Alert tone="error">{tenantError ?? data.error ?? error}</Alert>
      )}
      {data.data && <p aria-live="polite">{t('notes.unread', { count: data.data.unread })}</p>}
      {!!data.data?.unread && (
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() =>
            void run(
              () => regionApi(tenant, '/v1/notifications/read-all', { method: 'POST' }),
              undefined,
              data.reload,
            )
          }
        >
          {t('notes.markAll')}
        </Button>
      )}
      {data.data && !data.data.notifications.length && <p>{t('notes.none')}</p>}
      {data.data && data.data.notifications.length > 0 && (
        <Card>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {data.data.notifications.map((n) => (
              <li
                key={n.id}
                style={{ borderTop: '1px solid var(--eds-color-border)', padding: '12px 0' }}
              >
                {!n.read && <strong>{t('notes.new')} </strong>}
                {n.title && !LOCAL.includes(n.kind) && <strong>{n.title}: </strong>}
                {n.link && n.link.startsWith('/') ? (
                  <Link
                    href={n.link}
                    onClick={() => {
                      if (!n.read)
                        void regionApi(tenant, `/v1/notifications/${n.id}/read`, {
                          method: 'POST',
                        }).catch(() => undefined);
                    }}
                  >
                    {text(n)}
                  </Link>
                ) : (
                  text(n)
                )}
                <br />
                <small>{new Date(n.at).toLocaleString()}</small>
                {!n.read && (
                  <>
                    {' '}
                    <Button
                      variant="secondary"
                      disabled={busy}
                      onClick={() =>
                        void run(
                          () =>
                            regionApi(tenant, `/v1/notifications/${n.id}/read`, { method: 'POST' }),
                          undefined,
                          data.reload,
                        )
                      }
                    >
                      {t('notes.markRead')}
                    </Button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </PageShell>
  );
}
