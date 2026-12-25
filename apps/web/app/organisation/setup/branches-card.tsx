'use client';

import { type FormEvent, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { WeekdayPicker, weekdayList } from '../../../components/weekday-picker';
import { type Branch, type Structure, useAction } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

/** Branches, their contact details and working days (ADR 0007 §2). */
export function BranchesCard({
  tenant,
  structure,
  canCreate,
  onSaved,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  canCreate: boolean;
  onSaved: () => unknown;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [code, setCode] = useState('');
  const { notice, error, busy, run } = useAction();

  const add = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/branches', {
          method: 'POST',
          body: { name, code: code || null },
        }),
      t('setup.branches.added', { name }),
      () => {
        setName('');
        setCode('');
        return onSaved();
      },
    );
  };

  return (
    <Card title={t('setup.branches.title')}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <table className="eds-table">
        <thead>
          <tr>
            <th scope="col">{t('setup.branches.name')}</th>
            <th scope="col">{t('setup.branches.workingDays')}</th>
            <th scope="col">{t('setup.branches.contact')}</th>
            <th scope="col">
              <span className="eds-sr-only">{t('common.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {structure.branches.map((b) => (
            <tr key={b.id}>
              <td>
                {b.name}
                {b.code && ` (${b.code})`}
                {b.archived && ` — ${t('common.archived')}`}
              </td>
              <td>{weekdayList(b.workingDays)}</td>
              <td>{[b.phone, b.address].filter(Boolean).join(' · ') || '—'}</td>
              <td>
                {b.canManage && !b.archived && (
                  <Button variant="secondary" onClick={() => setEditing(b.id)}>
                    {t('common.edit')}
                    <span className="eds-sr-only"> {b.name}</span>
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {editing && (
        <BranchEditor
          key={editing}
          tenant={tenant}
          branch={structure.branches.find((b) => b.id === editing)!}
          canRename={canCreate}
          onDone={() => {
            setEditing(null);
            return onSaved();
          }}
          onCancel={() => setEditing(null)}
        />
      )}
      {canCreate && (
        <form onSubmit={add} style={{ marginTop: 24 }}>
          <h3>{t('setup.branches.add')}</h3>
          <TextField
            label={t('setup.branches.name')}
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={200}
            required
          />
          <TextField
            label={t('setup.branches.code')}
            hint={t('common.optional')}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            maxLength={20}
          />
          <Button type="submit" disabled={busy}>
            {t('setup.branches.add')}
          </Button>
        </form>
      )}
    </Card>
  );
}

function BranchEditor({
  tenant,
  branch,
  canRename,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  branch: Branch;
  canRename: boolean;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [name, setName] = useState(branch.name);
  const [address, setAddress] = useState(branch.address ?? '');
  const [phone, setPhone] = useState(branch.phone ?? '');
  const [days, setDays] = useState(branch.workingDays);
  const { error, busy, run } = useAction();

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/branches/${branch.id}`, {
          method: 'PATCH',
          body: {
            ...(canRename && name !== branch.name ? { name } : {}),
            address: address || null,
            phone: phone || null,
            workingDays: days,
          },
        }),
      undefined,
      onDone,
    );
  };

  return (
    <form
      onSubmit={save}
      style={{ marginTop: 24 }}
      aria-label={t('setup.branches.edit', { name: branch.name })}
    >
      <h3>{t('setup.branches.edit', { name: branch.name })}</h3>
      {error && <Alert tone="error">{error}</Alert>}
      {canRename && (
        <TextField
          label={t('setup.branches.name')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={200}
          required
        />
      )}
      <TextField
        label={t('setup.branches.address')}
        value={address}
        onChange={(e) => setAddress(e.target.value)}
        maxLength={500}
      />
      <TextField
        label={t('setup.branches.phone')}
        type="tel"
        value={phone}
        onChange={(e) => setPhone(e.target.value)}
        maxLength={20}
      />
      <WeekdayPicker legend={t('setup.branches.workingDays')} value={days} onChange={setDays} />
      <div style={{ display: 'flex', gap: 12 }}>
        <Button type="submit" disabled={busy || days.length === 0}>
          {t('common.save')}
        </Button>
        <Button variant="secondary" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </form>
  );
}
