'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff } from '../../lib/staff';

interface Permission {
  key: string;
  area: string;
  description: string;
  phase: number;
  privileged: boolean;
}
interface Role {
  id: string;
  name: string;
  description: string;
  system: boolean;
  enabled: boolean;
  permissions: string[];
  staffCount: number;
}
interface Catalogue {
  areas: string[];
  permissions: Permission[];
}
interface RoleBody {
  name: string;
  description: string;
  permissions: string[];
}

/** The custom role builder (ADR 0004). */
export function RolesView() {
  const { can, me } = useStaff();
  const manage = can('roles.manage');
  const [catalogue, setCatalogue] = useState<Catalogue | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [editing, setEditing] = useState<Role | 'new' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(
    () =>
      Promise.all([cp<Catalogue>('/v1/platform-permissions'), cp<Role[]>('/v1/roles')])
        .then(([c, r]) => {
          setCatalogue(c);
          setRoles(r);
        })
        .catch((e: unknown) => setNotice(describeError(e))),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const save = (body: RoleBody) =>
    (editing === 'new' || editing === null
      ? cp('/v1/roles', { body })
      : cp(`/v1/roles/${editing.id}`, { method: 'PATCH', body })
    )
      .then(() => {
        setEditing(null);
        setNotice(null);
        return load();
      })
      .catch((e: unknown) => setNotice(describeError(e)));

  const remove = (id: string) =>
    cp(`/v1/roles/${id}`, { method: 'DELETE' })
      .then(load)
      .catch((e: unknown) => setNotice(describeError(e)));

  if (!catalogue)
    return notice ? <Alert tone="error">{notice}</Alert> : <p>{t('common.loading')}</p>;
  return (
    <>
      <p>{t('admin.roles.intro')}</p>
      {notice && <Alert tone="error">{notice}</Alert>}
      {editing ? (
        <RoleEditor
          role={editing === 'new' ? null : editing}
          catalogue={catalogue}
          held={me.permissions}
          onSave={save}
          onCancel={() => setEditing(null)}
        />
      ) : (
        <>
          {manage && (
            <p>
              <Button onClick={() => setEditing('new')}>{t('admin.roles.create')}</Button>
            </p>
          )}
          {roles.map((r) => (
            <Card key={r.id} title={r.name}>
              <p>
                {r.description}
                {r.system && <strong> · {t('admin.roles.system')}</strong>}
                {!r.enabled && <strong> · {t('admin.roles.disabled')}</strong>}
              </p>
              <p style={{ color: 'var(--eds-color-text-muted)' }}>
                {t('admin.roles.staffCount', { count: r.staffCount })}
              </p>
              <details>
                <summary>{t('home.permissions.count', { count: r.permissions.length })}</summary>
                <ul>
                  {r.permissions.map((p) => (
                    <li key={p}>
                      <code>{p}</code>
                    </li>
                  ))}
                </ul>
              </details>
              {manage && !r.system && (
                <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
                  <Button variant="secondary" onClick={() => setEditing(r)}>
                    {t('common.edit')}
                  </Button>
                  {r.staffCount === 0 && (
                    <Button variant="danger" onClick={() => void remove(r.id)}>
                      {t('admin.roles.delete')}
                    </Button>
                  )}
                </div>
              )}
            </Card>
          ))}
        </>
      )}
    </>
  );
}

function RoleEditor({
  role,
  catalogue,
  held,
  onSave,
  onCancel,
}: {
  role: Role | null;
  catalogue: Catalogue;
  held: string[];
  onSave: (b: RoleBody) => Promise<unknown>;
  onCancel: () => void;
}) {
  const [name, setName] = useState(role?.name ?? '');
  const [description, setDescription] = useState(role?.description ?? '');
  const [perms, setPerms] = useState<string[]>(role?.permissions ?? []);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onSave({ name, description, permissions: perms });
  };
  return (
    <Card title={role ? role.name : t('admin.roles.create')}>
      <form onSubmit={submit} noValidate>
        <TextField
          label={t('admin.staff.name')}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <TextField
          label={t('admin.flags.description')}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        {catalogue.areas.map((area) => {
          const items = catalogue.permissions.filter((p) => p.area === area);
          if (!items.length) return null;
          return (
            <fieldset
              key={area}
              style={{
                border: '1px solid var(--eds-color-border)',
                borderRadius: 8,
                marginBottom: 12,
              }}
            >
              <legend style={{ fontWeight: 600, textTransform: 'capitalize' }}>
                {area.replace('_', ' ')}
              </legend>
              {items.map((p) => {
                // Privileged powers you do not hold cannot be given (the server enforces this too).
                const locked = p.privileged && !held.includes(p.key);
                return (
                  <label
                    key={p.key}
                    style={{ display: 'flex', gap: 8, marginBottom: 6, opacity: locked ? 0.6 : 1 }}
                  >
                    <input
                      type="checkbox"
                      disabled={locked}
                      checked={perms.includes(p.key)}
                      onChange={(e) =>
                        setPerms(
                          e.target.checked ? [...perms, p.key] : perms.filter((x) => x !== p.key),
                        )
                      }
                    />
                    <span>
                      {p.description} <code style={{ fontSize: 12 }}>{p.key}</code>
                      {p.privileged && <strong> · {t('admin.roles.privileged')}</strong>}
                    </span>
                  </label>
                );
              })}
            </fieldset>
          );
        })}
        <div style={{ display: 'flex', gap: 8 }}>
          <Button type="submit" disabled={!name.trim()}>
            {t('common.save')}
          </Button>
          <Button variant="secondary" onClick={onCancel}>
            {t('common.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
