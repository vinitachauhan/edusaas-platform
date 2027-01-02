'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { use, useCallback, useEffect, useState } from 'react';
import { browser } from 'react-dom';
import type { Terminology } from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, PageShell } from '@edusaas/ui';
import { ApiError } from '@edusaas/web-client';
import { AnnouncementBanners } from '../../components/announcement-banners';
import { ImpersonationBanner, type ImpersonationInfo } from '../../components/impersonation-banner';
import { describeError } from '../../lib/errors';
import { SubscriptionBanner } from '../../components/subscription-banner';
import { PushPrompt } from '../../components/push-prompt';
import { Dashboard } from './dashboard';
import { currentTenant, regionApi, setCurrentTenant } from '../../lib/tenant';

interface TenantView {
  tenant: {
    id: string;
    name: string;
    orgType: string;
    subscriptionState: string;
    country: string;
    planKey: string | null;
    trialEndsAt: string | null;
    upgradeRequired: boolean;
    enabledModules?: string[] | null;
    terminology: Terminology;
  };
  permissions: Record<string, string[]>;
  features: Record<string, boolean>;
  impersonation: ImpersonationInfo | null;
}

/** The organisation's home: the start of every role's dashboard in later phases. */
export function TenantHome() {
  use(browser('The open organisation is kept in this tab.'));
  const router = useRouter();
  const [tenant] = useState(currentTenant);
  const [view, setView] = useState<TenantView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    if (!tenant) {
      router.replace('/switch');
      return;
    }
    regionApi<TenantView>(tenant, '/v1/tenant')
      .then(setView)
      .catch((e: unknown) => {
        if (e instanceof ApiError && e.status === 401) {
          if (tenant.impersonation) setEnded(true);
          else router.replace('/switch');
        } else setError(describeError(e));
      });
  }, [tenant, router]);

  const endImpersonation = useCallback(() => {
    if (!tenant) return;
    void regionApi(tenant, '/v1/auth/logout', { method: 'POST' })
      .catch(() => undefined)
      .finally(() => {
        setCurrentTenant(null);
        setEnded(true);
      });
  }, [tenant]);

  if (ended) {
    return (
      <PageShell title={t('app.name')}>
        <Alert>{t('imp.ended')}</Alert>
      </PageShell>
    );
  }
  if (!tenant) return null;

  const mod = (m: string) => !view?.tenant.enabledModules || view.tenant.enabledModules.includes(m);
  return (
    <PageShell
      title={view?.tenant.name ?? tenant.name}
      banner={
        view?.impersonation ? (
          <ImpersonationBanner info={view.impersonation} onEnd={endImpersonation} />
        ) : undefined
      }
    >
      <h1 style={{ fontSize: 26 }}>
        {t('home.title', { name: view?.tenant.name ?? tenant.name })}
      </h1>
      {error && <Alert tone="error">{error}</Alert>}
      {view && (
        <SubscriptionBanner
          state={view.tenant.subscriptionState}
          trialEndsAt={view.tenant.trialEndsAt}
          upgradeRequired={view.tenant.upgradeRequired}
          canManage={!!view.permissions['tenant.billing.manage'] && !view.impersonation}
        />
      )}
      {view && <AnnouncementBanners tenant={tenant} />}
      {!view && !error && <p>{t('common.loading')}</p>}
      {view && (
        <>
          {!view.impersonation && <Dashboard tenant={tenant} />}
          <PushPrompt tenant={tenant} />
          {!view.impersonation && (
            <nav aria-label={t('app.name')} style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
              {view.permissions['org.structure.view'] && (
                <Link href="/organisation/setup">{t('home.setup')}</Link>
              )}
              {view.permissions['students.view'] && (
                <Link href="/students">{view.tenant.terminology.student.plural}</Link>
              )}
              {view.permissions['staff.view'] && (
                <Link href="/staff">{view.tenant.terminology.staff.plural}</Link>
              )}
              {view.permissions['admissions.view'] && !view.tenant.terminology.lite && (
                <Link href="/admissions">{t('home.admissions')}</Link>
              )}
              {view.permissions['org.import'] && <Link href="/imports">{t('home.imports')}</Link>}
              {view.permissions['timetable.view'] && (
                <Link href="/timetable">{t('home.timetable')}</Link>
              )}
              {view.permissions['attendance.mark'] && (
                <Link href="/attendance">{t('home.attendance')}</Link>
              )}
              {view.permissions['attendance.view']?.some(
                (s) => s === 'self' || s === 'linked_children',
              ) && <Link href="/attendance/mine">{t('home.myAttendance')}</Link>}
              {view.permissions['assessments.view'] && mod('assessment') && (
                <Link href="/assessments">{t('home.assessments')}</Link>
              )}
              {['marks.enter', 'marks.moderate', 'marks.approve', 'marks.edit_after_lock'].some(
                (k) => view.permissions[k],
              ) &&
                mod('assessment') && <Link href="/marks">{t('home.marks')}</Link>}
              {view.permissions['grading.manage'] && mod('assessment') && (
                <Link href="/grading">{t('home.grading')}</Link>
              )}
              {view.permissions['results.view']?.some(
                (s) => s !== 'self' && s !== 'linked_children',
              ) &&
                mod('results') && <Link href="/results">{t('home.results')}</Link>}
              {view.permissions['results.view']?.some(
                (s) => s === 'self' || s === 'linked_children',
              ) &&
                mod('results') && <Link href="/results/mine">{t('home.myResults')}</Link>}
              {view.permissions['online_tests.manage'] && mod('online_tests') && (
                <Link href="/online-tests">{t('home.onlineTests')}</Link>
              )}
              {view.permissions['online_tests.take'] && mod('online_tests') && (
                <Link href="/online-tests/mine">{t('home.myTests')}</Link>
              )}
              {view.permissions['fees.view']?.some(
                (s) => s !== 'self' && s !== 'linked_children',
              ) &&
                mod('fees') && <Link href="/fees">{t('home.fees')}</Link>}
              {view.permissions['fees.view']?.some(
                (s) => s === 'self' || s === 'linked_children',
              ) &&
                mod('fees') && <Link href="/fees/mine">{t('home.myFees')}</Link>}
              {view.permissions['ledger.view'] && mod('finance') && (
                <Link href="/finance">{t('home.finance')}</Link>
              )}
              <Link href="/notifications">{t('home.notifications')}</Link>
              {view.permissions['notices.view'] && mod('communication') && (
                <Link href="/notices">{t('home.notices')}</Link>
              )}
              {view.permissions['notices.view'] && mod('communication') && (
                <Link href="/calendar">{t('home.calendar')}</Link>
              )}
              {view.permissions['messages.send'] && mod('communication') && (
                <Link href="/messages">{t('home.messages')}</Link>
              )}
              {view.permissions['messaging.credits.manage'] && mod('communication') && (
                <Link href="/messaging">{t('home.messaging')}</Link>
              )}
              {view.permissions['lms.view'] && mod('lms') && (
                <Link href="/homework">{t('home.homework')}</Link>
              )}
              {view.permissions['lms.view'] && mod('lms') && (
                <Link href="/library">{t('home.library')}</Link>
              )}
              {(view.permissions['live_classes.join'] || view.permissions['recordings.view']) &&
                mod('live_classes') && <Link href="/live">{t('home.live')}</Link>}
              {view.permissions['hr.staff_attendance.view'] && mod('hr') && (
                <Link href="/hr">{t('home.hr')}</Link>
              )}
              {view.permissions['hr.leave.approve'] && mod('hr') && (
                <Link href="/hr/leave">{t('home.leaveApprovals')}</Link>
              )}
              {view.permissions['payroll.run'] && mod('payroll') && (
                <Link href="/payroll">{t('home.payroll')}</Link>
              )}
              {view.permissions['service_tasks.view'] && mod('operations') && (
                <Link href="/operations">{t('home.operations')}</Link>
              )}
              {view.permissions['visitors.manage'] && mod('operations') && (
                <Link href="/operations/visitors">{t('home.visitors')}</Link>
              )}
              {view.permissions['transport.view'] && mod('transport') && (
                <Link href="/transport">{t('home.transport')}</Link>
              )}
              {view.permissions['transport.track'] && mod('transport') && (
                <Link href="/transport/drive">{t('home.drive')}</Link>
              )}
              {(view.permissions['hostel.view'] || view.permissions['hostel.manage']) &&
                mod('hostel') && <Link href="/hostel">{t('home.hostel')}</Link>}
              {view.permissions['library.view'] && mod('library') && (
                <Link href="/books">{t('home.books')}</Link>
              )}
              {view.permissions['canteen.view'] && mod('canteen') && (
                <Link href="/canteen/mine">{t('home.canteenMine')}</Link>
              )}
              {(view.permissions['canteen.manage'] ||
                view.permissions['canteen.sell'] ||
                view.permissions['canteen.collect'] ||
                view.permissions['canteen.reports']) &&
                mod('canteen') && <Link href="/canteen">{t('home.canteen')}</Link>}
              {view.permissions['inventory.manage'] && mod('inventory') && (
                <Link href="/inventory">{t('home.inventory')}</Link>
              )}
              {view.permissions['devices.manage'] && (
                <Link href="/devices">{t('home.devices')}</Link>
              )}
              {view.permissions['reports.view'] && mod('reports') && (
                <Link href="/reports">{t('home.reports')}</Link>
              )}
              <Link href="/settings/device">{t('home.device')}</Link>
              {view.permissions['documents.issue'] && !view.tenant.terminology.lite && (
                <Link href="/certificates">{t('home.certificates')}</Link>
              )}
              {view.permissions['consent.manage'] && (
                <Link href="/consent">{t('home.consentPurposes')}</Link>
              )}
              {view.permissions['consent.give'] && (
                <Link href="/consent/mine">{t('home.myConsents')}</Link>
              )}
              {view.permissions['tenant.billing.manage'] && (
                <Link href="/billing">{t('home.billing')}</Link>
              )}
              {view.permissions['tenant.settings.manage'] && (
                <Link href="/settings/legal">{t('home.legal')}</Link>
              )}
              {view.permissions['tenant.settings.manage'] && (
                <Link href="/settings/domain">{t('home.domain')}</Link>
              )}
              {view.permissions['api_keys.manage'] && (
                <Link href="/settings/api-keys">{t('home.apiKeys')}</Link>
              )}
              {view.permissions['data.export'] && (
                <Link href="/organisation/data">{t('home.orgData')}</Link>
              )}
              {view.permissions['privacy.requests.manage'] && (
                <Link href="/privacy-requests">{t('home.privacyRequests')}</Link>
              )}
              <Link href="/help">{t('home.help')}</Link>
              <Link href="/my-data">{t('home.myData')}</Link>
              <Link href="/security">{t('home.security')}</Link>
              <Link href="/switch">{t('home.switch')}</Link>
            </nav>
          )}
          {view.impersonation && (
            <Button variant="danger" onClick={endImpersonation}>
              {t('imp.end')}
            </Button>
          )}
        </>
      )}
    </PageShell>
  );
}
