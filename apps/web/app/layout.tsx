import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { t } from '@edusaas/i18n';
import '@edusaas/ui/tokens.css';
import { ServiceWorker } from '../components/service-worker';

export const metadata: Metadata = {
  title: t('app.name'),
  description: t('app.tagline'),
  applicationName: t('app.name'),
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#1f4fd1',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        {children}
        <ServiceWorker />
      </body>
    </html>
  );
}
