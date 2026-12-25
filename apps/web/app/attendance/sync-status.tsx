'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button } from '@edusaas/ui';
import { type SyncReport, syncOutbox, useOnline, usePendingCount } from '../../lib/attendance';
import type { CurrentTenant } from '../../lib/tenant';

/**
 * Connection state and saves waiting on this device. Waiting saves are sent as soon as
 * the device is back online (and when the page opens); what happened is reported here:
 * marks kept because someone changed them since, and changes that need approval.
 */
export function SyncStatus({
  tenant,
  onSynced,
}: {
  tenant: CurrentTenant;
  onSynced?: (r: SyncReport) => void;
}) {
  const online = useOnline();
  const pending = usePendingCount(tenant.tenantId);
  const [report, setReport] = useState<SyncReport | null>(null);
  const [busy, setBusy] = useState(false);

  // The latest callback, without re-running the sync effect when the parent re-renders.
  const synced = useRef(onSynced);
  useEffect(() => {
    synced.current = onSynced;
  }, [onSynced]);
  const done = useCallback((r: SyncReport) => {
    if (r.sent.length || r.failed.length) {
      setReport(r);
      synced.current?.(r);
    }
  }, []);
  const sync = () => {
    setBusy(true);
    void syncOutbox(tenant)
      .then(done)
      .finally(() => setBusy(false));
  };

  // Back online (or the page opened online): send what is waiting.
  useEffect(() => {
    if (online) void syncOutbox(tenant).then(done);
  }, [online, tenant, done]);

  const conflicts = report?.sent.flatMap((s) => s.result.conflicts) ?? [];
  const requested = report?.sent.filter((s) => s.result.status === 'change_requested') ?? [];
  return (
    <div role="status" aria-live="polite">
      {!online && <Alert tone="warning">{t('offline.offline')}</Alert>}
      {pending > 0 && (
        <Alert tone="warning">
          {t('offline.pending', { count: pending })}{' '}
          {online && (
            <Button variant="secondary" disabled={busy} onClick={sync}>
              {t('offline.sendNow')}
            </Button>
          )}
          <br />
          <small>{t('offline.keepSignedIn')}</small>
        </Alert>
      )}
      {report && report.sent.length > 0 && (
        <Alert tone="success">
          {t('offline.synced', { count: report.sent.length })}
          {conflicts.length > 0 && <> {t('offline.conflicts', { count: conflicts.length })}</>}
          {requested.length > 0 && <> {t('offline.requested', { count: requested.length })}</>}
        </Alert>
      )}
      {report && report.failed.length > 0 && (
        <Alert tone="error">
          {t('offline.failed', { count: report.failed.length })}
          <ul>
            {report.failed.map((f) => (
              <li key={f.item.opId}>
                {f.item.label}: {f.message}
              </li>
            ))}
          </ul>
        </Alert>
      )}
    </div>
  );
}
