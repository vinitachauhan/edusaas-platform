'use client';

import { useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button } from '@edusaas/ui';
import { type CurrentTenant, regionApi } from '../lib/tenant';

interface Banner {
  id: string;
  title: string;
  kind: 'info' | 'maintenance' | 'feature';
  html: string;
  endsAt: string | null;
  dismissible: boolean;
}

const KEY = 'eds.dismissed-announcements';

function dismissed(): string[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as string[];
  } catch {
    return [];
  }
}

/**
 * EduSaaS announcements for this organisation (ADR 0006 §8). Maintenance notices stay
 * until they end; others can be dismissed on this device. The HTML comes from the control
 * plane's Markdown renderer, which escapes raw HTML, so it is safe to insert.
 */
export function AnnouncementBanners({ tenant }: { tenant: CurrentTenant }) {
  const [banners, setBanners] = useState<Banner[]>([]);
  // The home page renders only in the browser, so localStorage is available here.
  const [hidden, setHidden] = useState<string[]>(dismissed);
  useEffect(() => {
    regionApi<Banner[]>(tenant, '/v1/announcements')
      .then(setBanners)
      .catch(() => undefined);
  }, [tenant]);

  const dismiss = (id: string) => {
    const next = [...hidden, id].slice(-100);
    setHidden(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // Private browsing: dismissed for this page view only.
    }
  };

  const shown = banners.filter((b) => !b.dismissible || !hidden.includes(b.id));
  if (!shown.length) return null;
  return (
    <section aria-label={t('announcements.label')}>
      {shown.map((b) => (
        <Alert key={b.id} tone={b.kind === 'maintenance' ? 'warning' : 'info'}>
          <div
            style={{
              display: 'flex',
              gap: 16,
              justifyContent: 'space-between',
              alignItems: 'start',
            }}
          >
            <div>
              <strong>{b.title}</strong>
              <div dangerouslySetInnerHTML={{ __html: b.html }} />
            </div>
            {b.dismissible && (
              <Button
                variant="secondary"
                onClick={() => dismiss(b.id)}
                aria-label={t('announcements.dismiss', { title: b.title })}
              >
                {t('common.close')}
              </Button>
            )}
          </div>
        </Alert>
      ))}
    </section>
  );
}
