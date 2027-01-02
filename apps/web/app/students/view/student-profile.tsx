'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { type DocumentRow, DocumentsSection } from '../../../components/documents-section';
import {
  dateText,
  groupOptions,
  type Structure,
  useAction,
  useResource,
  useStructure,
} from '../../../lib/org';
import { genderOptions, genderText } from '../../../lib/people';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';
import { StudentAttendance } from './student-attendance';
import { StudentCertificates } from './student-certificates';
import { StudentConsents } from './student-consents';
import { StudentGuardians } from './student-guardians';
import { StudentResults } from './student-results';
import { StudentSiblings } from './student-siblings';
import { TagPicker } from '../../../components/tag-picker';
import { allergyOptions, containsLabel, dietLabel, dietOptions } from '../../../lib/canteen';

export interface StudentRecord {
  id: string;
  fullName: string;
  admissionNo: string | null;
  rollNo: string | null;
  branchId: string;
  groupId: string;
  group: string;
  status: 'active' | 'left' | 'graduated' | 'transferred';
  dateOfBirth: string | null;
  gender: string | null;
  admittedOn: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  bloodGroup: string | null;
  medicalNotes: string | null;
  allergies: string[];
  diets: string[];
  leftOn: string | null;
  leavingReason: string | null;
  hasAccount: boolean;
  guardians: {
    id: string;
    fullName: string;
    phone: string | null;
    email: string | null;
    occupation: string | null;
    relationship: string;
    isPrimary: boolean;
    emergencyContact: boolean;
    hasAccount: boolean;
  }[];
  siblings: { id: string; fullName: string; group: string; via: string[] }[];
  enrolments: {
    id: string;
    year: string;
    group: string | null;
    rollNo: string | null;
    status: string;
    startedOn: string;
    endedOn: string | null;
  }[];
  documents: DocumentRow[];
  certificates: {
    id: string;
    kind: string;
    serial: string;
    title: string;
    issuedAt: string;
    revoked: boolean;
  }[];
  can: { manage: boolean; guardians: boolean; issue: boolean; invite: boolean; consent: boolean };
}

const BLOOD = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

/** One student's record (ADR 0007 §4–5, §8–9). */
export function StudentProfile() {
  use(browser('Student records belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, hasModule, error: tenantError } = useTenant();
  const record = useResource<StudentRecord>(tenant, info && id ? `/v1/students/${id}` : null);
  const { structure } = useStructure(tenant, !!info && can('org.structure.view'));
  const [editing, setEditing] = useState(false);
  const invite = useAction();

  if (!tenant) return null;
  const s = record.data;
  const words = info?.tenant.terminology;
  const studentWord = words?.student.singular ?? t('student.title');

  const sendInvite = () =>
    invite.run(
      () => regionApi(tenant, `/v1/students/${s!.id}/invite`, { method: 'POST', body: {} }),
      t('student.invited'),
      record.reload,
    );

  return (
    <PageShell title={s?.fullName ?? studentWord}>
      <p>
        <Link href="/students">{t('student.back', { word: words?.student.plural ?? '' })}</Link>
      </p>
      {(tenantError || record.error) && <Alert tone="error">{tenantError ?? record.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      {id && !s && !record.error && <p>{t('common.loading')}</p>}
      {s && (
        <>
          <h1 style={{ fontSize: 26, marginBottom: 4 }}>{s.fullName}</h1>
          <p style={{ marginTop: 0 }}>
            {s.group}
            {s.admissionNo && ` · ${t('students.admissionNo')} ${s.admissionNo}`}
            {s.status !== 'active' && ` · ${t(`students.status.${s.status}`)}`}
          </p>
          <div role="status" aria-live="polite">
            {invite.notice && <Alert tone="success">{invite.notice}</Alert>}
          </div>
          {invite.error && <Alert tone="error">{invite.error}</Alert>}

          <Card title={t('student.profile')} headingLevel={2}>
            {editing ? (
              <EditStudent
                tenant={tenant}
                s={s}
                structure={structure}
                onDone={() => {
                  setEditing(false);
                  return record.reload();
                }}
                onCancel={() => setEditing(false)}
              />
            ) : (
              <>
                <dl
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'max-content 1fr',
                    gap: '6px 16px',
                  }}
                >
                  <dt>{t('students.dob')}</dt>
                  <dd>{dateText(s.dateOfBirth)}</dd>
                  <dt>{t('students.gender')}</dt>
                  <dd>{genderText(s.gender)}</dd>
                  <dt>{t('students.rollNo')}</dt>
                  <dd>{s.rollNo ?? '—'}</dd>
                  <dt>{t('student.admittedOn')}</dt>
                  <dd>{dateText(s.admittedOn)}</dd>
                  <dt>{t('students.phone')}</dt>
                  <dd>{s.phone ?? '—'}</dd>
                  <dt>{t('students.email')}</dt>
                  <dd>{s.email ?? '—'}</dd>
                  <dt>{t('student.address')}</dt>
                  <dd>{s.address ?? '—'}</dd>
                  <dt>{t('student.bloodGroup')}</dt>
                  <dd>{s.bloodGroup ?? '—'}</dd>
                  <dt>{t('student.medical')}</dt>
                  <dd>{s.medicalNotes ?? '—'}</dd>
                  <dt>{t('student.allergies')}</dt>
                  <dd>{s.allergies.map(containsLabel).join(', ') || '—'}</dd>
                  <dt>{t('student.diets')}</dt>
                  <dd>{s.diets.map(dietLabel).join(', ') || '—'}</dd>
                  {s.leftOn && (
                    <>
                      <dt>{t('student.leftOn')}</dt>
                      <dd>
                        {dateText(s.leftOn)}
                        {s.leavingReason && ` — ${s.leavingReason}`}
                      </dd>
                    </>
                  )}
                  <dt>{t('student.account')}</dt>
                  <dd>{s.hasAccount ? t('student.hasAccount') : t('student.noAccount')}</dd>
                </dl>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                  {s.can.manage && (
                    <Button onClick={() => setEditing(true)}>{t('common.edit')}</Button>
                  )}
                  {s.can.invite && !s.hasAccount && s.status === 'active' && (
                    <Button
                      variant="secondary"
                      onClick={() => void sendInvite()}
                      disabled={invite.busy}
                    >
                      {t('student.invite', { word: studentWord })}
                    </Button>
                  )}
                </div>
              </>
            )}
          </Card>

          <StudentGuardians tenant={tenant} s={s} words={words} onChanged={record.reload} />
          <StudentSiblings tenant={tenant} s={s} onChanged={record.reload} />

          <Card title={t('student.history')} headingLevel={2}>
            {s.enrolments.length ? (
              <table className="eds-table">
                <thead>
                  <tr>
                    <th scope="col">{words?.academicYear.singular}</th>
                    <th scope="col">{t('students.group')}</th>
                    <th scope="col">{t('students.rollNo')}</th>
                    <th scope="col">{t('student.outcome')}</th>
                  </tr>
                </thead>
                <tbody>
                  {s.enrolments.map((e) => (
                    <tr key={e.id}>
                      <td>{e.year}</td>
                      <td>{e.group ?? '—'}</td>
                      <td>{e.rollNo ?? '—'}</td>
                      <td>{t(`student.outcome.${e.status as 'active'}`)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p>{t('student.noHistory')}</p>
            )}
          </Card>

          <DocumentsSection
            tenant={tenant}
            owner={`students/${s.id}`}
            documents={s.documents}
            canManage={s.can.manage}
            onChanged={record.reload}
          />
          <StudentCertificates tenant={tenant} s={s} onChanged={record.reload} />
          <StudentConsents tenant={tenant} s={s} />
          {can('attendance.view') && <StudentAttendance tenant={tenant} studentId={s.id} />}
          {can('results.view') && hasModule('results') && (
            <StudentResults tenant={tenant} studentId={s.id} />
          )}
          {can('fees.view') && hasModule('fees') && (
            <p>
              <Link href={`/fees/student?id=${s.id}`}>{t('fees.openStudentFees')}</Link>
            </p>
          )}
        </>
      )}
    </PageShell>
  );
}

function EditStudent({
  tenant,
  s,
  structure,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  s: StudentRecord;
  structure: Structure | null;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    fullName: s.fullName,
    groupId: s.groupId,
    rollNo: s.rollNo ?? '',
    admissionNo: s.admissionNo ?? '',
    dateOfBirth: s.dateOfBirth ?? '',
    gender: s.gender ?? '',
    phone: s.phone ?? '',
    email: s.email ?? '',
    address: s.address ?? '',
    bloodGroup: s.bloodGroup ?? '',
    medicalNotes: s.medicalNotes ?? '',
  });
  const [allergies, setAllergies] = useState<string[]>(s.allergies);
  const [diets, setDiets] = useState<string[]>(s.diets);
  const { error, busy, run } = useAction();
  const groups = groupOptions(structure);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/students/${s.id}`, {
          method: 'PATCH',
          body: {
            fullName: f.fullName,
            ...(f.groupId !== s.groupId ? { groupId: f.groupId } : {}),
            rollNo: f.rollNo || null,
            admissionNo: f.admissionNo || null,
            dateOfBirth: f.dateOfBirth || null,
            gender: f.gender || null,
            phone: f.phone || null,
            email: f.email || null,
            address: f.address || null,
            bloodGroup: f.bloodGroup || null,
            medicalNotes: f.medicalNotes || null,
            allergies,
            diets,
          },
        }),
      undefined,
      onDone,
    );
  };
  return (
    <form onSubmit={save}>
      {error && <Alert tone="error">{error}</Alert>}
      <TextField
        label={t('students.name')}
        value={f.fullName}
        onChange={set('fullName')}
        maxLength={200}
        required
      />
      {groups.length > 0 && (
        <SelectField
          label={t('students.group')}
          hint={t('student.moveHint')}
          value={f.groupId}
          options={groups}
          onChange={set('groupId')}
        />
      )}
      <TextField
        label={t('students.admissionNo')}
        value={f.admissionNo}
        onChange={set('admissionNo')}
        maxLength={40}
      />
      <TextField
        label={t('students.rollNo')}
        value={f.rollNo}
        onChange={set('rollNo')}
        maxLength={20}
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
        label={t('students.phone')}
        type="tel"
        value={f.phone}
        onChange={set('phone')}
        maxLength={20}
      />
      <TextField
        label={t('students.email')}
        type="email"
        value={f.email}
        onChange={set('email')}
        maxLength={254}
      />
      <TextField
        label={t('student.address')}
        value={f.address}
        onChange={set('address')}
        maxLength={500}
      />
      <SelectField
        label={t('student.bloodGroup')}
        value={f.bloodGroup}
        options={[
          { value: '', label: t('common.notSet') },
          ...BLOOD.map((b) => ({ value: b, label: b })),
        ]}
        onChange={set('bloodGroup')}
      />
      <TextField
        label={t('student.medical')}
        hint={t('student.medicalHint')}
        value={f.medicalNotes}
        onChange={set('medicalNotes')}
        maxLength={2000}
      />
      <TagPicker
        legend={t('student.allergies')}
        hint={t('student.allergiesHint')}
        options={allergyOptions}
        value={allergies}
        onChange={setAllergies}
      />
      <TagPicker
        legend={t('student.diets')}
        options={dietOptions}
        value={diets}
        onChange={setDiets}
      />
      <div style={{ display: 'flex', gap: 12 }}>
        <Button type="submit" disabled={busy}>
          {t('common.save')}
        </Button>
        <Button variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}
