'use client';

import { type FormEvent, type ReactNode, useState } from 'react';
import { childKinds, type GroupKind, groupLabel } from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { branchOptions, type Group, type Structure, useAction } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

/**
 * The one group hierarchy (ADR 0007 §1), shown in the organisation's words:
 * classes and sections for a school, courses and batches for an institute.
 */
export function GroupsCard({
  tenant,
  structure,
  canManage,
  onSaved,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  canManage: boolean;
  onSaved: () => unknown;
}) {
  const terms = structure.terminology;
  const branches = branchOptions(structure);
  const [branchId, setBranchId] = useState(branches[0]?.value ?? '');
  const [parentId, setParentId] = useState('');
  const [name, setName] = useState('');
  const [capacity, setCapacity] = useState('');
  const [renaming, setRenaming] = useState<Group | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const { notice, error, busy, run } = useAction();

  const groups = structure.groups.filter((g) => showArchived || !g.archived);
  const byParent = (id: string | null, branch: string) =>
    groups
      .filter((g) => g.parentId === id && g.branchId === branch)
      .sort(
        (a, b) =>
          a.sortOrder - b.sortOrder || a.name.localeCompare(b.name, undefined, { numeric: true }),
      );
  const parent = structure.groups.find((g) => g.id === parentId) ?? null;
  const kinds = childKinds(terms, parent?.kind ?? null);
  const [kindChoice, setKind] = useState<GroupKind | ''>('');
  const kind = kinds.includes(kindChoice as GroupKind) ? (kindChoice as GroupKind) : kinds[0];
  const currentYear = structure.academicYears.find((y) => y.isCurrent);
  const plural = terms.hierarchy.map((k) => terms.kinds[k].plural).join(' / ');

  const add = (e: FormEvent) => {
    e.preventDefault();
    if (!kind) return;
    void run(
      () =>
        regionApi(tenant, '/v1/groups', {
          method: 'POST',
          body: {
            branchId,
            parentId: parentId || null,
            kind,
            name,
            capacity: capacity ? Number(capacity) : null,
            academicYearId: currentYear?.id ?? null,
          },
        }),
      t('setup.groups.added', { name: groupLabel(kind, name, terms) }),
      () => {
        setName('');
        setCapacity('');
        return onSaved();
      },
    );
  };
  const archive = (g: Group, archived: boolean) =>
    run(
      () => regionApi(tenant, `/v1/groups/${g.id}`, { method: 'PATCH', body: { archived } }),
      archived
        ? t('setup.groups.archived', { name: g.displayName })
        : t('setup.groups.restored', { name: g.displayName }),
      onSaved,
    );
  const remove = (g: Group) => {
    if (!window.confirm(t('setup.groups.confirmDelete', { name: g.displayName }))) return;
    void run(
      () => regionApi(tenant, `/v1/groups/${g.id}`, { method: 'DELETE' }),
      t('setup.groups.deleted', { name: g.displayName }),
      onSaved,
    );
  };

  const tree = (id: string | null, branch: string, depth: number): ReactNode => {
    const rows = byParent(id, branch);
    if (!rows.length) return null;
    return (
      <ul style={{ listStyle: depth ? 'circle' : 'disc', paddingInlineStart: 24, margin: '4px 0' }}>
        {rows.map((g) => (
          <li key={g.id} style={{ margin: '6px 0' }}>
            <span
              style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
            >
              <span>
                {groupLabel(g.kind, g.name, terms)}
                {g.capacity ? ` · ${t('setup.groups.capacityOf', { n: g.capacity })}` : ''}
                {g.archived && ` — ${t('common.archived')}`}
              </span>
              {canManage && (
                <>
                  <Button variant="secondary" onClick={() => setRenaming(g)}>
                    {t('setup.groups.rename')}
                    <span className="eds-sr-only"> {g.displayName}</span>
                  </Button>
                  <Button variant="secondary" onClick={() => void archive(g, !g.archived)}>
                    {g.archived ? t('setup.groups.restore') : t('setup.groups.archive')}
                    <span className="eds-sr-only"> {g.displayName}</span>
                  </Button>
                  <Button variant="danger" onClick={() => remove(g)}>
                    {t('common.delete')}
                    <span className="eds-sr-only"> {g.displayName}</span>
                  </Button>
                </>
              )}
            </span>
            {tree(g.id, branch, depth + 1)}
          </li>
        ))}
      </ul>
    );
  };

  return (
    <Card title={plural}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44 }}>
        <input
          type="checkbox"
          checked={showArchived}
          onChange={(e) => setShowArchived(e.target.checked)}
        />
        {t('setup.groups.showArchived')}
      </label>
      {structure.branches.map((b) => (
        <section key={b.id} aria-label={b.name}>
          {!terms.lite && <h3 style={{ marginBottom: 4 }}>{b.name}</h3>}
          {tree(null, b.id, 0) ?? <p>{t('setup.groups.none')}</p>}
        </section>
      ))}
      {renaming && (
        <RenameGroup
          key={renaming.id}
          tenant={tenant}
          group={renaming}
          onDone={() => {
            setRenaming(null);
            return onSaved();
          }}
          onCancel={() => setRenaming(null)}
        />
      )}
      {canManage && branches.length > 0 && (
        <form onSubmit={add} style={{ marginTop: 24 }}>
          <h3>{t('setup.groups.add')}</h3>
          {!terms.lite && branches.length > 1 && (
            <SelectField
              label={t('setup.groups.branch')}
              value={branchId}
              options={branches}
              onChange={(e) => {
                setBranchId(e.target.value);
                setParentId('');
              }}
            />
          )}
          {terms.hierarchy.length > 1 && (
            <SelectField
              label={t('setup.groups.parent')}
              value={parentId}
              options={[
                { value: '', label: t('setup.groups.topLevel') },
                ...structure.groups
                  .filter(
                    (g) =>
                      g.branchId === branchId && !g.archived && childKinds(terms, g.kind).length,
                  )
                  .map((g) => ({ value: g.id, label: g.displayName })),
              ]}
              onChange={(e) => setParentId(e.target.value)}
            />
          )}
          {kinds.length > 1 && (
            <SelectField
              label={t('setup.groups.kind')}
              value={kind}
              options={kinds.map((k) => ({ value: k, label: terms.kinds[k].singular }))}
              onChange={(e) => setKind(e.target.value as GroupKind)}
            />
          )}
          <TextField
            label={
              kind
                ? t('setup.groups.nameOf', { level: terms.kinds[kind].singular })
                : t('setup.groups.name')
            }
            hint={
              kind
                ? t('setup.groups.nameHint', { example: groupLabel(kind, name || '…', terms) })
                : undefined
            }
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={120}
            required
          />
          <TextField
            label={t('setup.groups.capacity')}
            hint={t('common.optional')}
            type="number"
            min={1}
            max={10000}
            value={capacity}
            onChange={(e) => setCapacity(e.target.value)}
          />
          <Button type="submit" disabled={busy || !kind}>
            {t('setup.groups.add')}
          </Button>
        </form>
      )}
    </Card>
  );
}

function RenameGroup({
  tenant,
  group,
  onDone,
  onCancel,
}: {
  tenant: CurrentTenant;
  group: Group;
  onDone: () => unknown;
  onCancel: () => void;
}) {
  const [name, setName] = useState(group.name);
  const [capacity, setCapacity] = useState(group.capacity ? String(group.capacity) : '');
  const { error, busy, run } = useAction();
  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, `/v1/groups/${group.id}`, {
          method: 'PATCH',
          body: { name, capacity: capacity ? Number(capacity) : null },
        }),
      undefined,
      onDone,
    );
  };
  return (
    <form onSubmit={save} style={{ marginTop: 24 }}>
      <h3>{t('setup.groups.renameOf', { name: group.displayName })}</h3>
      {error && <Alert tone="error">{error}</Alert>}
      <TextField
        label={t('setup.groups.name')}
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={120}
        required
      />
      <TextField
        label={t('setup.groups.capacity')}
        type="number"
        min={1}
        max={10000}
        value={capacity}
        onChange={(e) => setCapacity(e.target.value)}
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
