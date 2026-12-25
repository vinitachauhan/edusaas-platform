'use client';

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, TextField } from '@edusaas/ui';
import { cp } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useStaff, when } from '../../lib/staff';

interface StaffRow {
  id: string;
  email: string;
  displayName: string;
  status: string;
  lastSignInAt: string | null;
  roles: Array<{ id: string; name: string }>;
}
interface Role {
  id: string;
  name: string;
  enabled: boolean;
}
type Notice = { tone: 'success' | 'error'; text: string; link?: string };

/** Platform staff and the access review: who holds what, when they last signed in. */
export function StaffView() {
  const { can, me } = useStaff();
  const manage = can('staff.manage');
  const [rows, setRows] = useState<StaffRow[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [inv, setInv] = useState({ email: '', displayName: '', roleIds: [] as string[] });

  const load = useCallback(
    () =>
      Promise.all([cp<StaffRow[]>('/v1/staff'), cp<Role[]>('/v1/roles')])
        .then(([s, r]) => {
          setRows(s);
          setRoles(r);
        })
        .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) })),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  function run<T>(p: Promise<T>, after?: (r: T) => void) {
    return p
      .then((r) => {
        setNotice(null);
        after?.(r);
        return load();
      })
      .catch((e: unknown) => setNotice({ tone: 'error', text: describeError(e) }));
  }

  const invite = (e: FormEvent) => {
    e.preventDefault();
    const email = inv.email;
    void run(cp<{ inviteUrl: string }>('/v1/staff/invite', { body: inv }), (r) => {
      setNotice({ tone: 'success', text: t('admin.staff.invited', { email }), link: r.inviteUrl });
      setInv({ email: '', displayName: '', roleIds: [] });
    });
  };

  return (
    <>
      {notice && (
        <Alert tone={notice.tone}>
          {notice.text}
          {notice.link && (
            <span style={{ display: 'block', marginTop: 8 }}>
              <code style={{ wordBreak: 'break-all' }}>{notice.link}</code>
            </span>
          )}
        </Alert>
      )}
      <table className="eds-table">
        <thead>
          <tr>
            <th scope="col">{t('admin.staff.name')}</th>
            <th scope="col">{t('admin.staff.roles')}</th>
            <th scope="col">{t('admin.staff.status')}</th>
            <th scope="col">{t('admin.staff.lastSignIn')}</th>
            {manage && <th scope="col">{t('admin.imp.col.actions')}</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((s) => (
            <tr key={s.id}>
              <td>
                {s.displayName}
                <div style={{ color: 'var(--eds-color-text-muted)', fontSize: 14 }}>{s.email}</div>
              </td>
              <td>
                {manage && s.id !== me.id ? (
                  <RolePicker
                    roles={roles}
                    initial={s.roles.map((r) => r.id)}
                    onSave={(ids) => run(cp(`/v1/staff/${s.id}/roles`, { body: { roleIds: ids } }))}
                  />
                ) : (
                  s.roles.map((r) => r.name).join(', ')
                )}
              </td>
              <td>{s.status}</td>
              <td>{s.lastSignInAt ? when(s.lastSignInAt) : t('common.never')}</td>
              {manage && (
                <td>
                  <div style={{ display: 'grid', gap: 8 }}>
                    {s.id !== me.id && s.status !== 'disabled' && (
                      <Button
                        variant="danger"
                        onClick={() =>
                          void run(cp(`/v1/staff/${s.id}/disable`, { method: 'POST' }))
                        }
                      >
                        {t('admin.staff.disable')}
                      </Button>
                    )}
                    {s.status === 'disabled' && (
                      <Button
                        variant="secondary"
                        onClick={() => void run(cp(`/v1/staff/${s.id}/enable`, { method: 'POST' }))}
                      >
                        {t('admin.staff.enable')}
                      </Button>
                    )}
                    {s.status === 'invited' && (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          void run(
                            cp<{ inviteUrl: string }>(`/v1/staff/${s.id}/invite`, {
                              method: 'POST',
                            }),
                            (r) =>
                              setNotice({
                                tone: 'success',
                                text: t('admin.staff.invited', { email: s.email }),
                                link: r.inviteUrl,
                              }),
                          )
                        }
                      >
                        {t('admin.staff.resendInvite')}
                      </Button>
                    )}
                    {s.id !== me.id && s.status === 'active' && (
                      <Button
                        variant="secondary"
                        onClick={() =>
                          void run(cp(`/v1/staff/${s.id}/reset-mfa`, { method: 'POST' }))
                        }
                      >
                        {t('admin.staff.resetMfa')}
                      </Button>
                    )}
                  </div>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {manage && (
        <div style={{ marginTop: 32 }}>
          <Card title={t('admin.staff.invite')}>
            <form onSubmit={invite} noValidate>
              <TextField
                label={t('admin.email')}
                type="email"
                value={inv.email}
                onChange={(e) => setInv({ ...inv, email: e.target.value })}
              />
              <TextField
                label={t('admin.staff.name')}
                value={inv.displayName}
                onChange={(e) => setInv({ ...inv, displayName: e.target.value })}
              />
              <fieldset style={{ border: 'none', padding: 0, marginBottom: 16 }}>
                <legend style={{ fontWeight: 600, marginBottom: 8 }}>
                  {t('admin.staff.roles')}
                </legend>
                {roles
                  .filter((r) => r.enabled)
                  .map((r) => (
                    <label key={r.id} style={{ display: 'flex', gap: 8, marginBottom: 4 }}>
                      <input
                        type="checkbox"
                        checked={inv.roleIds.includes(r.id)}
                        onChange={(e) =>
                          setInv({
                            ...inv,
                            roleIds: e.target.checked
                              ? [...inv.roleIds, r.id]
                              : inv.roleIds.filter((x) => x !== r.id),
                          })
                        }
                      />
                      {r.name}
                    </label>
                  ))}
              </fieldset>
              <Button
                type="submit"
                disabled={!inv.email || !inv.displayName || inv.roleIds.length === 0}
              >
                {t('admin.staff.invite')}
              </Button>
            </form>
          </Card>
        </div>
      )}
    </>
  );
}

function RolePicker({
  roles,
  initial,
  onSave,
}: {
  roles: Role[];
  initial: string[];
  onSave: (ids: string[]) => Promise<unknown>;
}) {
  const [ids, setIds] = useState(initial);
  const changed = ids.length !== initial.length || ids.some((i) => !initial.includes(i));
  return (
    <fieldset style={{ border: 'none', padding: 0, margin: 0 }}>
      <legend className="eds-sr-only">{t('admin.staff.roles')}</legend>
      {roles.map((r) => (
        <label key={r.id} style={{ display: 'flex', gap: 6, fontSize: 14 }}>
          <input
            type="checkbox"
            checked={ids.includes(r.id)}
            onChange={(e) =>
              setIds(e.target.checked ? [...ids, r.id] : ids.filter((x) => x !== r.id))
            }
          />
          {r.name}
        </label>
      ))}
      {changed && (
        <Button variant="secondary" style={{ marginTop: 8 }} onClick={() => void onSave(ids)}>
          {t('admin.staff.saveRoles')}
        </Button>
      )}
    </fieldset>
  );
}
