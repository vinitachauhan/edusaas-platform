'use client';

import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button } from '@edusaas/ui';

export interface ImpersonationInfo {
  staffName: string;
  ticketRef: string;
  endsAt: string;
}

/**
 * Shown on every page while platform staff act as this person (ADR 0004).
 * It cannot be dismissed; when the time runs out the page asks to sign in again.
 */
export function ImpersonationBanner({
  info,
  onEnd,
}: {
  info: ImpersonationInfo;
  onEnd: () => void;
}) {
  const endsAt = new Date(info.endsAt).getTime();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(id);
  }, []);
  const minutes = Math.max(0, Math.ceil((endsAt - now) / 60_000));
  useEffect(() => {
    if (minutes === 0) onEnd();
  }, [minutes, onEnd]);
  return (
    <div
      role="region"
      aria-label={t('imp.end')}
      style={{
        background: '#7a2e0e',
        color: '#ffffff',
        padding: '12px 24px',
        display: 'flex',
        gap: 16,
        alignItems: 'center',
        flexWrap: 'wrap',
        position: 'sticky',
        top: 0,
        zIndex: 50,
      }}
    >
      <p style={{ margin: 0, flex: '1 1 320px' }}>
        <strong>{t('imp.banner', { ticket: info.ticketRef })}</strong>{' '}
        <span>{t('imp.by', { name: info.staffName })}</span> ·{' '}
        <span>{t('imp.endsIn', { minutes })}</span>
      </p>
      <Button
        variant="secondary"
        style={{ color: '#ffffff', borderColor: '#ffffff' }}
        onClick={onEnd}
      >
        {t('imp.end')}
      </Button>
    </div>
  );
}
