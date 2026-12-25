'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import { type MessageKey, t } from '@edusaas/i18n';
import { Alert, Button } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { cp } from '../lib/api';
import { describeError } from '../lib/errors';
import { StaffContext, type StaffMe } from '../lib/staff';

const NAV: Array<{ href: string; label: MessageKey; needs: string[] }> = [
  { href: '/tenants', label: 'admin.nav.tenants', needs: ['platform.tenants.view'] },
  {
    href: '/impersonation',
    label: 'admin.nav.impersonation',
    needs: ['platform.impersonation.request', 'platform.impersonation.approve'],
  },
  {
    href: '/breakglass',
    label: 'admin.nav.breakglass',
    needs: ['platform.breakglass.request', 'platform.breakglass.approve'],
  },
  {
    href: '/flags',
    label: 'admin.nav.flags',
    needs: ['platform.flags.view', 'platform.flags.manage'],
  },
  {
    href: '/staff',
    label: 'admin.nav.staff',
    needs: ['platform.staff.view', 'platform.staff.manage'],
  },
  {
    href: '/roles',
    label: 'admin.nav.roles',
    needs: ['platform.staff.view', 'platform.staff.manage', 'platform.roles.manage'],
  },
  {
    href: '/plans',
    label: 'admin.nav.plans',
    needs: ['platform.billing.view', 'platform.plans.manage', 'platform.pricing.manage'],
  },
  {
    href: '/pricing',
    label: 'admin.nav.pricing',
    needs: ['platform.billing.view', 'platform.pricing.manage'],
  },
  {
    href: '/coupons',
    label: 'admin.nav.coupons',
    needs: ['platform.billing.view', 'platform.plans.manage', 'platform.tenants.discount'],
  },
  {
    href: '/billing',
    label: 'admin.nav.billing',
    needs: ['platform.billing.view', 'platform.billing.reports'],
  },
  {
    href: '/analytics',
    label: 'admin.nav.analytics',
    needs: ['platform.analytics.view', 'platform.billing.reports'],
  },
  { href: '/support', label: 'admin.nav.support', needs: ['platform.tickets.work'] },
  {
    href: '/support/report',
    label: 'admin.nav.slaReport',
    needs: ['platform.sla.view', 'platform.sla.manage'],
  },
  { href: '/kb', label: 'admin.nav.kb', needs: ['platform.kb.manage'] },
  {
    href: '/announcements',
    label: 'admin.nav.announcements',
    needs: ['platform.announcements.manage'],
  },
  { href: '/status-page', label: 'admin.nav.statusPage', needs: ['platform.status.manage'] },
  {
    href: '/data-requests',
    label: 'admin.nav.dataRequests',
    needs: ['platform.data_requests.manage', 'platform.tenants.delete'],
  },
  { href: '/audit', label: 'admin.nav.audit', needs: ['platform.audit.view'] },
  { href: '/account', label: 'admin.nav.account', needs: [] },
];

/**
 * Frame for every signed-in console page: loads the staff member, sends them to
 * sign-in or MFA set-up when needed, and shows only the sections they can use.
 */
export function AdminShell({
  title,
  needs = [],
  children,
}: {
  title: string;
  needs?: string[];
  children: ReactNode;
}) {
  use(browser('The console renders in the browser with the staff session cookie.'));
  const router = useRouter();
  const pathname = usePathname();
  const [me, setMe] = useState<StaffMe | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(
    () =>
      cp<StaffMe>('/v1/auth/me')
        .then((m) => {
          if (!m.mfa.satisfiedThisSession) router.replace('/enroll');
          else setMe(m);
        })
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.status === 401)
            router.replace(`/sign-in?returnTo=${encodeURIComponent(pathname)}`);
          else setError(describeError(e));
        }),
    [router, pathname],
  );

  useEffect(() => {
    void reload();
  }, [reload]);

  const signOut = () =>
    void cp('/v1/auth/logout', { method: 'POST' })
      .catch(() => undefined)
      .then(() => router.push('/sign-in'));

  const allowed = me && (needs.length === 0 || needs.some((k) => me.permissions.includes(k)));
  return (
    <>
      <a href="#main" className="eds-skip-link" style={{ position: 'absolute', left: -9999 }}>
        Skip to content
      </a>
      <div
        role="note"
        style={{
          background: '#7a2e0e',
          color: '#fff',
          padding: '8px 24px',
          display: 'flex',
          gap: 16,
          flexWrap: 'wrap',
        }}
      >
        <span>{t('admin.restricted')}</span>
        {me && <span>{t('admin.env', { env: me.environment })}</span>}
      </div>
      <header
        style={{
          padding: '12px 24px',
          borderBottom: '1px solid var(--eds-color-border)',
          display: 'flex',
          gap: 16,
          alignItems: 'center',
          flexWrap: 'wrap',
        }}
      >
        <strong>
          {t('app.name')} · {t('admin.title')}
        </strong>
        {me && (
          <>
            <span style={{ marginLeft: 'auto', color: 'var(--eds-color-text-muted)' }}>
              {me.displayName} ({me.roles.map((r) => r.name).join(', ') || '—'})
            </span>
            <Button variant="secondary" onClick={signOut}>
              {t('common.signOut')}
            </Button>
          </>
        )}
      </header>
      <div style={{ display: 'flex', flexWrap: 'wrap' }}>
        {me && (
          <nav
            aria-label={t('admin.nav.label')}
            style={{ padding: 24, minWidth: 200, borderRight: '1px solid var(--eds-color-border)' }}
          >
            <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}>
              {NAV.filter(
                (n) => n.needs.length === 0 || n.needs.some((k) => me.permissions.includes(k)),
              ).map((n) => (
                <li key={n.href}>
                  <Link
                    href={n.href}
                    aria-current={pathname.startsWith(n.href) ? 'page' : undefined}
                    style={{ fontWeight: pathname.startsWith(n.href) ? 700 : 400 }}
                  >
                    {t(n.label)}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        )}
        <main id="main" style={{ padding: 24, flex: '1 1 600px', minWidth: 0 }}>
          <h1 style={{ fontSize: 26, marginTop: 0 }}>{title}</h1>
          {error && <Alert tone="error">{error}</Alert>}
          {!me && !error && <p>{t('common.loading')}</p>}
          {me && !allowed && <Alert tone="error">{t('admin.forbidden')}</Alert>}
          {me && allowed && <StaffContext value={{ me, reload }}>{children}</StaffContext>}
        </main>
      </div>
    </>
  );
}
