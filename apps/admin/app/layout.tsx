import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { t } from '@edusaas/i18n';
import '@edusaas/ui/tokens.css';

export const metadata: Metadata = {
  title: `${t('app.name')} · ${t('admin.title')}`,
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
