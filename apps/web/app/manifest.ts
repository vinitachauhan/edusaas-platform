import type { MetadataRoute } from 'next';
import { t } from '@edusaas/i18n';

/** PWA manifest. The service worker (public/sw.js) keeps the app shell for offline attendance and shows push notifications (ADR 0011 §6). */
export const dynamic = 'force-static';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: t('app.name'),
    short_name: t('app.name'),
    description: t('app.tagline'),
    start_url: '/',
    display: 'standalone',
    background_color: '#ffffff',
    theme_color: '#1f4fd1',
    icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
    shortcuts: [
      { name: t('home.notices'), url: '/notices' },
      { name: t('home.messages'), url: '/messages' },
    ],
  };
}
