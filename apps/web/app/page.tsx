import Link from 'next/link';
import { t } from '@edusaas/i18n';
import { PageShell } from '@edusaas/ui';

export default function HomePage() {
  return (
    <PageShell title={t('app.name')}>
      <h1>{t('app.name')}</h1>
      <p>{t('app.tagline')}</p>
      <p style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
        <Link href="/sign-in" style={{ fontWeight: 600 }}>
          {t('common.signIn')}
        </Link>
        <Link href="/signup">{t('signup.cta')}</Link>
      </p>
    </PageShell>
  );
}
