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

interface StaffRecord {
  id: string;
  fullName: string;
  employeeNo: string | null;
  designation: string | null;
  branchId: string;
  departmentId: string | null;
  email: string | null;
  phone: string | null;
  dateOfBirth: string | null;
  gender: string | null;
  joinedOn: string | null;
  qualifications: string | null;
  address: string | null;
  status: string;
  leftOn: string | null;
  hasAccount: boolean;
  subjects: { id: string; name: string; code: string | null }[];
  assignedGroups: { role: string; groupId: string; group: string; subject: string | null }[];
  roles: string[];
  documents: DocumentRow[];
  can: { manage: boolean; invite: boolean };
}

interface Role {
  id: string;
  name: string;
  allowed_scopes: string[];
  default_scope: string;
  enabled: boolean;
}

/** One staff member's record (ADR 0007 §4–5). */
export function StaffProfile() {
  use(browser('Staff records belong to the organisation open in this tab.'));
  const id = useSearchParams().get('id');
  const { tenant, info, can, error: tenantError } = useTenant();
  const record = useResource<StaffRecord>(tenant, info && id ? `/v1/staff/${id}` : null);
  const { structure } = useStructure(tenant, !!info && can('org.structure.view'));
  const [editing, setEditing] = useState(false);

  if (!tenant) return null;
  const s = record.data;
  const words = info?.tenant.terminology;
  const department = structure?.departments.find((d) => d.id === s?.departmentId)?.name;

  return (
    <PageShell title={s?.fullName ?? t('staff.profile')}>
      <p>
        <Link href="/staff">{t('student.back', { word: words?.staff.plural ?? '' })}</Link>
      </p>
      {(tenantError || record.error) && <Alert tone="error">{tenantError ?? record.error}</Alert>}
      {!id && <Alert tone="error">{t('common.notFound')}</Alert>}
      {id && !s && !record.error && <p>{t('common.loading')}</p>}
      {s && (
        <>
          <h1 style={{ fontSize: 26, marginBottom: 4 }}>{s.fullName}</h1>
          <p style={{ marginTop: 0 }}>
            {[s.designation, department, s.employeeNo].filter(Boolean).join(' · ')}
          </p>
          <Card title={t('student.profile')} headingLevel={2}>
            {editing ? (
              <EditStaff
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
                  <dt>{t('students.phone')}</dt>
                  <dd>{s.phone ?? '—'}</dd>
                  <dt>{t('students.email')}</dt>
                  <dd>{s.email ?? '—'}</dd>
                  <dt>{t('students.dob')}</dt>
                  <dd>{dateText(s.dateOfBirth)}</dd>
                  <dt>{t('students.gender')}</dt>
                  <dd>{genderText(s.gender)}</dd>
                  <dt>{t('staff.joinedOn')}</dt>
                  <dd>{dateText(s.joinedOn)}</dd>
                  <dt>{t('staff.qualifications')}</dt>
                  <dd style={{ whiteSpace: 'pre-wrap' }}>{s.qualifications ?? '—'}</dd>
                  <dt>{t('student.address')}</dt>
                  <dd>{s.address ?? '—'}</dd>
                  <dt>{t('student.account')}</dt>
                  <dd>
                    {s.hasAccount
                      ? `${t('student.hasAccount')}${s.roles.length ? ` (${s.roles.join(', ')})` : ''}`
                      : t('student.noAccount')}
                  </dd>
                </dl>
                {s.can.manage && (
                  <Button onClick={() => setEditing(true)}>{t('common.edit')}</Button>
                )}
              </>
            )}
          </Card>

          <Subjects tenant={tenant} s={s} structure={structure} onChanged={record.reload} />

          <Card title={t('staff.assigned')} headingLevel={2}>
            {s.assignedGroups.length ? (
              <ul>
                {s.assignedGroups.map((a, i) => (
                  <li key={i}>
                    {a.group}
                    {a.subject && ` · ${a.subject}`} · {a.role}
                  </li>
                ))}
              </ul>
            ) : (
              <p>{t('staff.noAssigned')}</p>
            )}
          </Card>

          {s.can.invite && !s.hasAccount && s.status === 'active' && can('roles.view') && (
            <InviteStaff tenant={tenant} s={s} structure={structure} onDone={record.reload} />
          )}

          <DocumentsSection
            tenant={tenant}
            owner={`staff/${s.id}`}
            documents={s.documents}
            canManage={s.can.manage}
            onChanged={record.reload}
          />
        </>
      )}
    </PageShell>
  );
}

function Subjects({
  tenant,
  s,
  structure,
  onChanged,
}: {
  tenant: CurrentTenant;
  s: StaffRecord;
  structure: Structure | null;
  onChanged: () => unknown;
}) {
  const [editing, setEditing] = useState(false);
  const [chosen, setChosen] = useState<string[]>(s.subjects.map((x) => x.id));
  const { error, busy, run } = useAction();
  const all = structure?.subjects ?? [];
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/staff/${s.id}/subjects`, {
          method: 'PUT',
          body: { subjectIds: chosen },
        }),
      undefined,
      () => {
        setEditing(false);
        return onChanged();
      },
    );
  };
  return (
    <Card title={t('staff.subjects')} headingLevel={2}>
      {error && <Alert tone="error">{error}</Alert>}
      {!editing && (
        <>
          <p>
            {s.subjects.length ? s.subjects.map((x) => x.name).join(', ') : t('staff.noSubjects')}
          </p>
          {s.can.manage && all.length > 0 && (
            <Button variant="secondary" onClick={() => setEditing(true)}>
              {t('staff.editSubjects')}
            </Button>
          )}
        </>
      )}
      {editing && (
        <form onSubmit={save}>
          <fieldset style={{ border: 'none', padding: 0 }}>
            <legend className="eds-sr-only">{t('staff.subjects')}</legend>
            {all.map((x) => (
              <label
                key={x.id}
                style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44 }}
              >
                <input
                  type="checkbox"
                  checked={chosen.includes(x.id)}
                  onChange={(e) =>
                    setChosen(
                      e.target.checked ? [...chosen, x.id] : chosen.filter((c) => c !== x.id),
                    )
                  }
                />
                {x.name}
                {x.code && ` (${x.code})`}
              </label>
            ))}
          </fieldset>
          <div style={{ display: 'flex', gap: 12 }}>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
            <Button variant="secondary" onClick={() => setEditing(false)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

const STAFF_SCOPES = ['tenant', 'branch', 'department', 'group', 'subject_in_group'] as const;
type StaffScope = (typeof STAFF_SCOPES)[number];

/** Gives the staff member an app account with one role and scope. */
function InviteStaff({
  tenant,
  s,
  structure,
  onDone,
}: {
  tenant: CurrentTenant;
  s: StaffRecord;
  structure: Structure | null;
  onDone: () => unknown;
}) {
  const roles = useResource<Role[]>(tenant, '/v1/roles');
  const usable = (roles.data ?? []).filter(
    (r) =>
      r.enabled && r.allowed_scopes.some((x) => (STAFF_SCOPES as readonly string[]).includes(x)),
  );
  const [roleId, setRoleId] = useState('');
  const [scope, setScope] = useState<StaffScope | ''>('');
  const [groupId, setGroupId] = useState('');
  const [subjectId, setSubjectId] = useState('');
  const [identifier, setIdentifier] = useState(s.email ?? s.phone ?? '');
  const { notice, error, busy, run } = useAction();
  const role = usable.find((r) => r.id === roleId) ?? usable[0];
  const scopes = (role?.allowed_scopes ?? []).filter((x): x is StaffScope =>
    (STAFF_SCOPES as readonly string[]).includes(x),
  );
  const chosenScope: StaffScope | undefined = scopes.includes(scope as StaffScope)
    ? (scope as StaffScope)
    : (scopes.find((x) => x === role?.default_scope) ?? scopes[0]);
  const groups = groupOptions(structure, s.branchId);

  const scopeBody = () => {
    switch (chosenScope) {
      case 'tenant':
        return { type: 'tenant' };
      case 'branch':
        return { type: 'branch', branchId: s.branchId };
      case 'department':
        return { type: 'department', departmentId: s.departmentId };
      case 'group':
        return { type: 'group', groupId };
      case 'subject_in_group':
        return { type: 'subject_in_group', groupId, subjectId };
      default:
        return null;
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!role) return;
    void run(
      () =>
        regionApi(tenant, `/v1/staff/${s.id}/invite`, {
          method: 'POST',
          body: { roleId: role.id, scope: scopeBody(), identifier: identifier || undefined },
        }),
      t('student.invited'),
      onDone,
    );
  };
  const needsGroup = chosenScope === 'group' || chosenScope === 'subject_in_group';
  return (
    <Card title={t('staff.invite')} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {(error || roles.error) && <Alert tone="error">{error ?? roles.error}</Alert>}
      {usable.length > 0 && (
        <form onSubmit={submit}>
          <SelectField
            label={t('staff.role')}
            value={role?.id ?? ''}
            options={usable.map((r) => ({ value: r.id, label: r.name }))}
            onChange={(e) => setRoleId(e.target.value)}
          />
          <SelectField
            label={t('staff.scope')}
            value={chosenScope ?? ''}
            options={scopes
              .filter((x) => x !== 'department' || s.departmentId)
              .map((x) => ({ value: x, label: t(`staff.scope.${x}`) }))}
            onChange={(e) => setScope(e.target.value as StaffScope)}
          />
          {needsGroup && (
            <SelectField
              label={t('students.group')}
              value={groupId}
              options={[{ value: '', label: t('common.choose') }, ...groups]}
              onChange={(e) => setGroupId(e.target.value)}
              required
            />
          )}
          {chosenScope === 'subject_in_group' && (
            <SelectField
              label={t('staff.subject')}
              value={subjectId}
              options={[
                { value: '', label: t('common.choose') },
                ...(structure?.subjects ?? []).map((x) => ({ value: x.id, label: x.name })),
              ]}
              onChange={(e) => setSubjectId(e.target.value)}
              required
            />
          )}
          <TextField
            label={t('staff.inviteTo')}
            hint={t('staff.inviteToHint')}
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
            maxLength={254}
            required
          />
          <Button
            type="submit"
            disabled={
              busy || (needsGroup && !groupId) || (chosenScope === 'subject_in_group' && !subjectId)
            }
          >
            {t('staff.sendInvite')}
          </Button>
        </form>
      )}
    </Card>
  );
}

function EditStaff({
  tenant,
  s,
  structure,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  s: StaffRecord;
  structure: Structure | null;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [f, setF] = useState({
    fullName: s.fullName,
    employeeNo: s.employeeNo ?? '',
    designation: s.designation ?? '',
    departmentId: s.departmentId ?? '',
    email: s.email ?? '',
    phone: s.phone ?? '',
    dateOfBirth: s.dateOfBirth ?? '',
    gender: s.gender ?? '',
    joinedOn: s.joinedOn ?? '',
    qualifications: s.qualifications ?? '',
    address: s.address ?? '',
  });
  const { error, busy, run } = useAction();
  const departments = (structure?.departments ?? []).filter((d) => d.branchId === s.branchId);
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) =>
    setF({ ...f, [k]: e.target.value });
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/staff/${s.id}`, {
          method: 'PATCH',
          body: Object.fromEntries(
            Object.entries(f).map(([k, v]) => [k, k === 'fullName' ? v : v || null]),
          ),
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
      <TextField
        label={t('staff.employeeNo')}
        value={f.employeeNo}
        onChange={set('employeeNo')}
        maxLength={40}
      />
      <TextField
        label={t('staff.designation')}
        value={f.designation}
        onChange={set('designation')}
        maxLength={120}
      />
      {departments.length > 0 && (
        <SelectField
          label={t('staff.department')}
          value={f.departmentId}
          options={[
            { value: '', label: t('common.none') },
            ...departments.map((d) => ({ value: d.id, label: d.name })),
          ]}
          onChange={set('departmentId')}
        />
      )}
      <TextField
        label={t('students.email')}
        type="email"
        value={f.email}
        onChange={set('email')}
        maxLength={254}
      />
      <TextField
        label={t('students.phone')}
        type="tel"
        value={f.phone}
        onChange={set('phone')}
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
        label={t('staff.joinedOn')}
        type="date"
        value={f.joinedOn}
        onChange={set('joinedOn')}
      />
      <TextField
        label={t('staff.qualifications')}
        value={f.qualifications}
        onChange={set('qualifications')}
        maxLength={2000}
      />
      <TextField
        label={t('student.address')}
        value={f.address}
        onChange={set('address')}
        maxLength={500}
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
