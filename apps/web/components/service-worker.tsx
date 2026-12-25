'use client';

import { useEffect } from 'react';

/**
 * Registers the service worker (production builds only), then hands it the page and
 * the script files already loaded, so this page opens again without a connection.
 */
export function ServiceWorker() {
  useEffect(() => {
    if (process.env.NODE_ENV !== 'production' || !('serviceWorker' in navigator)) return;
    let cancelled = false;
    void navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        if (cancelled) return;
        const urls = [
          location.pathname,
          ...performance
            .getEntriesByType('resource')
            .map((e) => e.name)
            .filter((u) => u.startsWith(`${location.origin}/_next/static/`)),
        ];
        reg.active?.postMessage({ type: 'eds-cache', urls });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}
