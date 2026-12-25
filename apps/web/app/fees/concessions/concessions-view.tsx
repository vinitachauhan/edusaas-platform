'use client';

import Link from 'next/link';
import { use, useState } from 'react';
import { browser } from 'react-dom';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, PageShell, SelectField, TextField } from '@edusaas/ui';
import { useAction, useResource } from '../../../lib/org';
import { regionApi } from '../../../lib/tenant';
import { useTenant } from '../../../lib/use-tenant';

interface ConcessionType {
  id: string;
  name: string;
  kind: 'percent' | 'fixed';
  value: number;
  isScholarship: boolean;
  archived: boolean;
}

interface Concession {
  id: string;
  studentId: string;
  studentName: string;
  groupName: string;
  typeName: string;
  kind: 'percent' | 'fixed';
  value: number;
  isScholarship: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'revoked';
  reason: string | null;
  canDecide: boolean;
  canRevoke: boolean;
}

interface StudentHit {
  id: string;
  fullName: string;
  group: string;
  admissionNo: string | null;
}

const valueText = (kind: 'percent' | 'fixed', value: number) =>
  kind === 'percent' ? `${value}%` : new Intl.NumberFormat().format(value / 100);

/** Concession and scholarship types, and proposals a second person decides (ADR 0010 §2). */
export function ConcessionsView() {
  use(browser('Fees belong to the organisation open in this tab.'));
  const { tenant, info, can, error: tenantError } = useTenant();
  const allowed = !!info && can('fees.view');
  const [status, setStatus] = useState('pending');
  const types = useResource<{ types: ConcessionType[]; canManage: boolean }>(
    tenant,
    allowed ? '/v1/fees/concession-types' : null,
  );
  const list = useResource<{ concessions: Concession[]; canPropose: boolean }>(
    tenant,
    allowed ? `/v1/fees/concessions${status ? `?status=${status}` : ''}` : null,
  );
  const [typeForm, setTypeForm] = useState({
    name: '',
    kind: 'percent',
    value: '',
    isScholarship: false,
  });
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<StudentHit[] | null>(null);
  const [proposal, setProposal] = useState({ studentId: '', typeId: '', reason: '' });
  const { notice, error, busy, run } = useAction();
  if (!tenant) return null;

  const addType = () =>
    run(
      () =>
        regionApi(tenant, '/v1/fees/concession-types', {
          method: 'POST',
          body: {
            name: typeForm.name,
            kind: typeForm.kind,
            value:
              typeForm.kind === 'percent'
                ? Number(typeForm.value)
                : Math.round(Number(typeForm.value) * 100),
            isScholarship: typeForm.isScholarship,
          },
        }),
      t('fees.typeAdded'),
      async () => {
        setTypeForm({ name: '', kind: 'percent', value: '', isScholarship: false });
        await types.reload();
      },
    );

  const search = () =>
    run(async () => {
      const r = await regionApi<{ students: StudentHit[] }>(
        tenant,
        `/v1/students?q=${encodeURIComponent(query)}&limit=20`,
      );
      setHits(r.students);
    });

  const propose = () =>
    run(
      () => regionApi(tenant, '/v1/fees/concessions', { method: 'POST', body: proposal }),
      t('fees.proposed'),
      async () => {
        setProposal({ studentId: '', typeId: '', reason: '' });
        setHits(null);
        setQuery('');
        await list.reload();
      },
    );

  const decide = (c: Concession, decision: 'approve' | 'reject' | 'revoke') =>
    run(
      () =>
        regionApi(tenant, `/v1/fees/concessions/${c.id}/decision`, {
          method: 'POST',
          body: { decision },
        }),
      t(`fees.decision.${decision}`),
      list.reload,
    );

  const liveTypes = (types.data?.types ?? []).filter((x) => !x.archived);

  return (
    <PageShell title={t('fees.concessions')}>
      <p>
        <Link href="/fees">{t('fees.title')}</Link>
      </p>
      <h1 style={{ fontSize: 26 }}>{t('fees.concessions')}</h1>
      <p>{t('fees.concessionsIntro')}</p>
      {(tenantError || list.error || types.error) && (
        <Alert tone="error">{tenantError ?? list.error ?? types.error}</Alert>
      )}
      {info && !allowed && <Alert tone="warning">{t('common.noAccess')}</Alert>}
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}

      <SelectField
        label={t('fees.showStatus')}
        value={status}
        onChange={(e) => setStatus(e.target.value)}
        options={[
          { value: '', label: t('fees.allStatuses') },
          ...(['pending', 'approved', 'rejected', 'revoked'] as const).map((s) => ({
            value: s,
            label: t(`fees.concessionStatus.${s}`),
          })),
        ]}
      />
      {list.data && !list.data.concessions.length && <p>{t('fees.noConcessions')}</p>}
      {!!list.data?.concessions.length && (
        <div
          role="region"
          aria-label={t('fees.concessions')}
          tabIndex={0}
          style={{ overflowX: 'auto' }}
        >
          <table className="eds-table">
            <caption className="eds-sr-only">{t('fees.concessions')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('fees.student')}</th>
                <th scope="col">{t('fees.concessionType')}</th>
                <th scope="col">{t('fees.reason')}</th>
                <th scope="col">{t('fees.statusLabel')}</th>
                <th scope="col">{t('fees.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {list.data.concessions.map((c) => (
                <tr key={c.id}>
                  <td>
                    <Link href={`/fees/student?id=${c.studentId}`}>{c.studentName}</Link> ·{' '}
                    {c.groupName}
                  </td>
                  <td>
                    {c.typeName} ({valueText(c.kind, c.value)})
                    {c.isScholarship && ` · ${t('fees.scholarship')}`}
                  </td>
                  <td>{c.reason}</td>
                  <td>{t(`fees.concessionStatus.${c.status}`)}</td>
                  <td>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      {c.canDecide && (
                        <>
                          <Button disabled={busy} onClick={() => void decide(c, 'approve')}>
                            {t('fees.approve')}
                            <span className="eds-sr-only"> {c.studentName}</span>
                          </Button>
                          <Button
                            variant="secondary"
                            disabled={busy}
                            onClick={() => void decide(c, 'reject')}
                          >
                            {t('fees.reject')}
                            <span className="eds-sr-only"> {c.studentName}</span>
                          </Button>
                        </>
                      )}
                      {c.canRevoke && (
                        <Button
                          variant="secondary"
                          disabled={busy}
                          onClick={() => void decide(c, 'revoke')}
                        >
                          {t('fees.revoke')}
                          <span className="eds-sr-only"> {c.studentName}</span>
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {list.data?.canPropose && (
        <Card title={t('fees.propose')}>
          <TextField
            label={t('fees.findStudent')}
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Button
            variant="secondary"
            disabled={busy || query.trim().length < 2}
            onClick={() => void search()}
          >
            {t('fees.search')}
          </Button>
          {hits && (
            <SelectField
              label={t('fees.student')}
              value={proposal.studentId}
              onChange={(e) => setProposal({ ...proposal, studentId: e.target.value })}
              options={[
                { value: '', label: hits.length ? t('common.choose') : t('fees.noStudentsFound') },
                ...hits.map((h) => ({
                  value: h.id,
                  label: `${h.fullName} · ${h.group}${h.admissionNo ? ` · ${h.admissionNo}` : ''}`,
                })),
              ]}
            />
          )}
          <SelectField
            label={t('fees.concessionType')}
            value={proposal.typeId}
            onChange={(e) => setProposal({ ...proposal, typeId: e.target.value })}
            options={[
              { value: '', label: t('common.choose') },
              ...liveTypes.map((x) => ({
                value: x.id,
                label: `${x.name} (${valueText(x.kind, x.value)})`,
              })),
            ]}
          />
          <TextField
            label={t('fees.reason')}
            value={proposal.reason}
            maxLength={300}
            onChange={(e) => setProposal({ ...proposal, reason: e.target.value })}
          />
          <Button
            disabled={busy || !proposal.studentId || !proposal.typeId || !proposal.reason.trim()}
            onClick={() => void propose()}
          >
            {t('fees.sendForApproval')}
          </Button>
        </Card>
      )}

      {types.data && (
        <Card title={t('fees.concessionTypes')}>
          {!types.data.types.length && <p>{t('fees.noTypes')}</p>}
          <ul>
            {types.data.types.map((x) => (
              <li key={x.id}>
                {x.name}: {valueText(x.kind, x.value)}
                {x.isScholarship && ` · ${t('fees.scholarship')}`}
                {x.archived && ` · ${t('fees.archived')}`}
              </li>
            ))}
          </ul>
          {types.data.canManage && (
            <>
              <TextField
                label={t('fees.typeName')}
                value={typeForm.name}
                maxLength={80}
                onChange={(e) => setTypeForm({ ...typeForm, name: e.target.value })}
              />
              <SelectField
                label={t('fees.typeKind')}
                value={typeForm.kind}
                onChange={(e) => setTypeForm({ ...typeForm, kind: e.target.value })}
                options={[
                  { value: 'percent', label: t('fees.kindPercent') },
                  { value: 'fixed', label: t('fees.kindFixed') },
                ]}
              />
              <TextField
                label={typeForm.kind === 'percent' ? t('fees.percentValue') : t('fees.fixedValue')}
                inputMode="decimal"
                value={typeForm.value}
                onChange={(e) => setTypeForm({ ...typeForm, value: e.target.value })}
              />
              <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 16 }}>
                <input
                  type="checkbox"
                  checked={typeForm.isScholarship}
                  onChange={(e) => setTypeForm({ ...typeForm, isScholarship: e.target.checked })}
                  style={{ width: 22, height: 22 }}
                />
                {t('fees.isScholarship')}
              </label>
              <Button
                variant="secondary"
                disabled={busy || !typeForm.name.trim() || !(Number(typeForm.value) > 0)}
                onClick={() => void addType()}
              >
                {t('fees.addType')}
              </Button>
            </>
          )}
        </Card>
      )}
    </PageShell>
  );
}
