'use client';

import Link from 'next/link';
import { use } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, PageShell } from '@edusaas/ui';
import { useStructure } from '../../../lib/org';
import { useTenant } from '../../../lib/use-tenant';
import { BranchesCard } from './branches-card';
import { CalendarCard } from './calendar-card';
import { GroupsCard } from './groups-card';
import { RoomsBellsCard } from './rooms-bells-card';
import { TerminologyCard } from './terminology-card';

/**
 * Organisation setup (ADR 0007 §1–3): what levels are called, branches and working
 * days, the group tree, academic years, holidays, rooms and bell schedules.
 */
export function SetupView() {
  use(browser('Setup belongs to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('org.structure.view');
  const { structure, error, reload } = useStructure(tenant, allowed);

  if (!tenant) return null;
  const lite = structure?.terminology.lite ?? false;
  return (
    <PageShell title={t('setup.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('setup.title')}</h1>
      {(tenantError || error) && <Alert tone="error">{tenantError ?? error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {allowed && !structure && !error && <p>{t('common.loading')}</p>}
      {structure && (
        <>
          {can('tenant.settings.manage') && (
            <TerminologyCard tenant={tenant} structure={structure} onSaved={reload} />
          )}
          {!lite && (
            <BranchesCard
              tenant={tenant}
              structure={structure}
              canCreate={can('branches.manage')}
              onSaved={reload}
            />
          )}
          <GroupsCard
            tenant={tenant}
            structure={structure}
            canManage={can('org.structure.manage')}
            onSaved={reload}
          />
          <CalendarCard
            tenant={tenant}
            structure={structure}
            canManage={can('org.structure.manage')}
            onSaved={reload}
          />
          {!lite && (
            <RoomsBellsCard
              tenant={tenant}
              structure={structure}
              canManage={can('org.structure.manage')}
            />
          )}
        </>
      )}
    </PageShell>
  );
}
