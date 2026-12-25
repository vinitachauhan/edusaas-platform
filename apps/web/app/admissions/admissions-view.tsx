'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import {
  branchOptions,
  groupOptions,
  type Structure,
  useAction,
  useResource,
  useStructure,
} from '../../lib/org';
import { genderOptions, relationshipOptions } from '../../lib/people';
import { type CurrentTenant, regionApi } from '../../lib/tenant';
import { useTenant } from '../../lib/use-tenant';
import { OPEN_STAGES, SOURCES, type Stage, sourceText, stageText } from './stages';

interface Enquiry {
  id: string;
  number: number;
  group: string | null;
  childName: string;
  guardianName: string;
  guardianPhone: string | null;
  source: string | null;
  stage: Stage;
  visitAt: string | null;
  testAt: string | null;
  offerExpiresOn: string | null;
  updatedAt: string;
}

/** The admissions pipeline (ADR 0007 §7): enquiry → visit → test → offer → admitted. */
export function AdmissionsView() {
  use(browser('Admissions belong to the organisation open in this tab.'));
  const router = useRouter();
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('admissions.view');
  const { structure } = useStructure(tenant, allowed && can('org.structure.view'));
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [closed, setClosed] = useState<Stage | ''>('');
  const data = useResource<{ counts: Partial<Record<Stage, number>>; enquiries: Enquiry[] }>(
    tenant,
    allowed ? `/v1/admissions${search ? `?q=${encodeURIComponent(search)}` : ''}` : null,
  );
  const [adding, setAdding] = useState(false);

  if (!tenant) return null;
  const list = data.data?.enquiries ?? [];
  const counts = data.data?.counts ?? {};
  const find = (e: FormEvent) => {
    e.preventDefault();
    setSearch(q.trim());
  };

  return (
    <PageShell title={t('adm.title')}>
      <p>
        <Link href="/home">{t('common.back')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('adm.title')}</h1>
      {(tenantError || data.error) && <Alert tone="error">{tenantError ?? data.error}</Alert>}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      {allowed && (
        <>
          {can('admissions.manage') && structure && (
            <Button
              onClick={() => setAdding((a) => !a)}
              aria-expanded={adding}
              style={{ marginBottom: 16 }}
            >
              {t('adm.new')}
            </Button>
          )}
          {adding && structure && (
            <NewEnquiry
              tenant={tenant}
              structure={structure}
              onCreated={(id) => router.push(`/admissions/view?id=${id}`)}
            />
          )}
          <form
            onSubmit={find}
            role="search"
            style={{ display: 'flex', gap: 12, alignItems: 'end', flexWrap: 'wrap' }}
          >
            <div style={{ flex: '1 1 260px' }}>
              <TextField
                label={t('adm.search')}
                hint={t('adm.searchHint')}
                value={q}
                onChange={(e) => setQ(e.target.value)}
                maxLength={100}
              />
            </div>
            <div style={{ marginBottom: 16 }}>
              <Button type="submit">{t('students.find')}</Button>
            </div>
          </form>
          <div
            style={{
              display: 'grid',
              gap: 16,
              gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              alignItems: 'start',
            }}
          >
            {OPEN_STAGES.map((stage) => {
              const items = list.filter((e) => e.stage === stage);
              return (
                <section
                  key={stage}
                  aria-labelledby={`col-${stage}`}
                  style={{
                    border: '1px solid var(--eds-color-border)',
                    borderRadius: 8,
                    padding: 12,
                  }}
                >
                  <h2 id={`col-${stage}`} style={{ fontSize: 18, marginTop: 0 }}>
                    {stageText(stage)}{' '}
                    <span style={{ fontWeight: 400 }}>({counts[stage] ?? 0})</span>
                  </h2>
                  {items.length ? (
                    <ul
                      style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 8 }}
                    >
                      {items.map((e) => (
                        <li
                          key={e.id}
                          style={{
                            border: '1px solid var(--eds-color-border)',
                            borderRadius: 6,
                            padding: 8,
                          }}
                        >
                          <Link href={`/admissions/view?id=${e.id}`}>
                            #{e.number} {e.childName}
                          </Link>
                          <div style={{ fontSize: 14, color: 'var(--eds-color-text-muted)' }}>
                            {e.group ?? '—'} · {e.guardianName}
                            {stage === 'visit' &&
                              e.visitAt &&
                              ` · ${new Date(e.visitAt).toLocaleString()}`}
                            {stage === 'test' &&
                              e.testAt &&
                              ` · ${new Date(e.testAt).toLocaleString()}`}
                            {stage === 'offer' &&
                              e.offerExpiresOn &&
                              ` · ${t('adm.offerUntil', { date: e.offerExpiresOn })}`}
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p style={{ margin: 0 }}>{t('adm.emptyStage')}</p>
                  )}
                </section>
              );
            })}
          </div>
          <Card title={t('adm.closed')}>
            <SelectField
              label={t('adm.show')}
              value={closed}
              options={[
                { value: '', label: t('common.choose') },
                ...(['admitted', 'rejected', 'withdrawn'] as const).map((s) => ({
                  value: s,
                  label: `${stageText(s)} (${counts[s] ?? 0})`,
                })),
              ]}
              onChange={(e) => setClosed(e.target.value as Stage | '')}
            />
            {closed && (
              <ul>
                {list
                  .filter((e) => e.stage === closed)
                  .map((e) => (
                    <li key={e.id}>
                      <Link href={`/admissions/view?id=${e.id}`}>
                        #{e.number} {e.childName}
                      </Link>{' '}
                      · {e.group ?? '—'} · {sourceText(e.source)}
                    </li>
                  ))}
              </ul>
            )}
          </Card>
        </>
      )}
    </PageShell>
  );
}

function NewEnquiry({
  tenant,
  structure,
  onCreated,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  onCreated: (id: string) => void;
}) {
  const branches = branchOptions(structure);
  const current = structure.academicYears.find((y) => y.isCurrent);
  const [f, setF] = useState({
    branchId: branches[0]?.value ?? '',
    academicYearId: current?.id ?? '',
    groupId: '',
    childName: '',
    dateOfBirth: '',
    gender: '',
    guardianName: '',
    guardianPhone: '',
    guardianEmail: '',
    relationship: 'mother',
    source: 'walk_in',
    notes: '',
  });
  const { error, busy, run } = useAction();
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi<{ id: string }>(tenant, '/v1/admissions', {
          method: 'POST',
          body: {
            branchId: f.branchId,
            academicYearId: f.academicYearId || null,
            groupId: f.groupId || null,
            childName: f.childName,
            dateOfBirth: f.dateOfBirth || null,
            gender: f.gender || null,
            guardianName: f.guardianName,
            guardianPhone: f.guardianPhone || null,
            guardianEmail: f.guardianEmail || null,
            relationship: f.relationship,
            source: f.source,
            notes: f.notes || null,
          },
        }),
      undefined,
      (r) => onCreated(r.id),
    );
  };
  return (
    <Card title={t('adm.new')}>
      <form onSubmit={submit}>
        {error && <Alert tone="error">{error}</Alert>}
        {branches.length > 1 && (
          <SelectField
            label={t('setup.groups.branch')}
            value={f.branchId}
            options={branches}
            onChange={set('branchId')}
          />
        )}
        {structure.academicYears.length > 0 && (
          <SelectField
            label={structure.terminology.academicYear.singular}
            value={f.academicYearId}
            options={[
              { value: '', label: t('common.notSet') },
              ...structure.academicYears
                .filter((y) => !y.closed)
                .map((y) => ({ value: y.id, label: y.name })),
            ]}
            onChange={set('academicYearId')}
          />
        )}
        <SelectField
          label={t('adm.wantsGroup')}
          value={f.groupId}
          options={[
            { value: '', label: t('common.notSet') },
            ...groupOptions(structure, f.branchId),
          ]}
          onChange={set('groupId')}
        />
        <TextField
          label={t('adm.childName')}
          value={f.childName}
          onChange={set('childName')}
          maxLength={200}
          required
          autoComplete="off"
        />
        <TextField
          label={t('students.dob')}
          type="date"
          value={f.dateOfBirth}
          onChange={set('dateOfBirth')}
        />
        <SelectField
          label={t('students.gender')}
          value={f.gender}
          options={genderOptions()}
          onChange={set('gender')}
        />
        <TextField
          label={t('students.guardianName')}
          value={f.guardianName}
          onChange={set('guardianName')}
          maxLength={200}
          required
        />
        <SelectField
          label={t('students.relationship')}
          value={f.relationship}
          options={relationshipOptions()}
          onChange={set('relationship')}
        />
        <TextField
          label={t('students.phone')}
          type="tel"
          value={f.guardianPhone}
          onChange={set('guardianPhone')}
          maxLength={20}
          required={!f.guardianEmail}
        />
        <TextField
          label={t('students.email')}
          type="email"
          value={f.guardianEmail}
          onChange={set('guardianEmail')}
          maxLength={254}
        />
        <SelectField
          label={t('adm.source')}
          value={f.source}
          options={SOURCES.map((s) => ({ value: s, label: sourceText(s) }))}
          onChange={set('source')}
        />
        <TextField
          label={t('adm.notes')}
          hint={t('common.optional')}
          value={f.notes}
          onChange={set('notes')}
          maxLength={4000}
        />
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
      </form>
    </Card>
  );
}
