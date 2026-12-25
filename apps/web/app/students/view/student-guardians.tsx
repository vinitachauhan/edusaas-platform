'use client';

import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import type { Terminology } from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { useAction } from '../../../lib/org';
import { relationshipOptions, relationshipText } from '../../../lib/people';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';
import type { StudentRecord } from './student-profile';

interface Found {
  id: string;
  fullName: string;
  phone: string | null;
  email: string | null;
  children: { id: string; fullName: string; group: string }[];
}

/** Parents and guardians: a sibling's parent is linked, not copied (ADR 0007 §4). */
export function StudentGuardians({
  tenant,
  s,
  words,
  onChanged,
}: {
  tenant: CurrentTenant;
  s: StudentRecord;
  words: Terminology | undefined;
  onChanged: () => unknown;
}) {
  const [mode, setMode] = useState<'none' | 'existing' | 'new'>('none');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found[] | null>(null);
  const [relationship, setRelationship] = useState('mother');
  const [isPrimary, setIsPrimary] = useState(false);
  const [g, setG] = useState({ fullName: '', phone: '', email: '', occupation: '' });
  const { notice, error, busy, run } = useAction();
  const title = words?.guardian.plural ?? t('student.guardians');

  const search = (e: FormEvent) => {
    e.preventDefault();
    void run(() =>
      regionApi<Found[]>(tenant, `/v1/guardians?q=${encodeURIComponent(q.trim())}`),
    ).then((r) => r && setFound(r));
  };
  const link = (body: Record<string, unknown>, name: string) =>
    run(
      () =>
        regionApi(tenant, `/v1/students/${s.id}/guardians`, {
          method: 'POST',
          body: { ...body, relationship, isPrimary },
        }),
      t('student.guardianLinked', { name }),
      () => {
        setMode('none');
        setFound(null);
        setQ('');
        setG({ fullName: '', phone: '', email: '', occupation: '' });
        return onChanged();
      },
    );
  const addNew = (e: FormEvent) => {
    e.preventDefault();
    void link(
      {
        guardian: {
          fullName: g.fullName,
          phone: g.phone || null,
          email: g.email || null,
          occupation: g.occupation || null,
        },
      },
      g.fullName,
    );
  };
  const unlink = (id: string, name: string) => {
    if (!window.confirm(t('student.confirmUnlink', { name }))) return;
    void run(
      () => regionApi(tenant, `/v1/students/${s.id}/guardians/${id}`, { method: 'DELETE' }),
      t('student.guardianUnlinked', { name }),
      onChanged,
    );
  };

  const relationFields = (
    <>
      <SelectField
        label={t('students.relationship')}
        value={relationship}
        options={relationshipOptions()}
        onChange={(e) => setRelationship(e.target.value)}
      />
      <label
        style={{ display: 'flex', gap: 8, alignItems: 'center', minHeight: 44, marginBottom: 16 }}
      >
        <input
          type="checkbox"
          checked={isPrimary}
          onChange={(e) => setIsPrimary(e.target.checked)}
        />
        {t('student.primaryContact')}
      </label>
    </>
  );

  return (
    <Card title={title} headingLevel={2}>
      <div role="status" aria-live="polite">
        {notice && <Alert tone="success">{notice}</Alert>}
      </div>
      {error && <Alert tone="error">{error}</Alert>}
      {s.guardians.length ? (
        <ul style={{ paddingInlineStart: 20 }}>
          {s.guardians.map((x) => (
            <li key={x.id} style={{ margin: '8px 0' }}>
              <Link href={`/guardians/view?id=${x.id}`}>{x.fullName}</Link> ·{' '}
              {relationshipText(x.relationship)}
              {x.isPrimary && ` · ${t('student.primary')}`}
              {[x.phone, x.email].filter(Boolean).length > 0 &&
                ` · ${[x.phone, x.email].filter(Boolean).join(', ')}`}
              {x.hasAccount && ` · ${t('student.hasAccount')}`}{' '}
              {s.can.guardians && (
                <Button variant="secondary" onClick={() => unlink(x.id, x.fullName)}>
                  {t('student.unlink')}
                  <span className="eds-sr-only"> {x.fullName}</span>
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p>{t('student.noGuardians')}</p>
      )}
      {s.can.guardians && mode === 'none' && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Button variant="secondary" onClick={() => setMode('existing')}>
            {t('student.linkExisting')}
          </Button>
          <Button variant="secondary" onClick={() => setMode('new')}>
            {t('student.addGuardian', { word: words?.guardian.singular ?? '' })}
          </Button>
        </div>
      )}
      {mode === 'existing' && (
        <div>
          <form onSubmit={search} role="search">
            <TextField
              label={t('student.findGuardian')}
              hint={t('student.findGuardianHint')}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              minLength={2}
              maxLength={100}
              required
            />
            <div style={{ display: 'flex', gap: 12 }}>
              <Button type="submit" disabled={busy}>
                {t('students.find')}
              </Button>
              <Button variant="secondary" onClick={() => setMode('none')}>
                {t('common.cancel')}
              </Button>
            </div>
          </form>
          {found && (
            <>
              {relationFields}
              {found.length ? (
                <ul style={{ paddingInlineStart: 20 }}>
                  {found
                    .filter((f) => !s.guardians.some((x) => x.id === f.id))
                    .map((f) => (
                      <li key={f.id} style={{ margin: '8px 0' }}>
                        {f.fullName} · {[f.phone, f.email].filter(Boolean).join(', ')}
                        {f.children.length > 0 &&
                          ` · ${t('student.parentOf', { names: f.children.map((c) => c.fullName).join(', ') })}`}{' '}
                        <Button
                          onClick={() => void link({ guardianId: f.id }, f.fullName)}
                          disabled={busy}
                        >
                          {t('student.link')}
                          <span className="eds-sr-only"> {f.fullName}</span>
                        </Button>
                      </li>
                    ))}
                </ul>
              ) : (
                <p>{t('student.noMatches')}</p>
              )}
            </>
          )}
        </div>
      )}
      {mode === 'new' && (
        <form onSubmit={addNew}>
          <TextField
            label={t('students.guardianName')}
            value={g.fullName}
            onChange={(e) => setG({ ...g, fullName: e.target.value })}
            maxLength={200}
            required
          />
          {relationFields}
          <TextField
            label={t('students.phone')}
            type="tel"
            value={g.phone}
            onChange={(e) => setG({ ...g, phone: e.target.value })}
            maxLength={20}
            required={!g.email}
          />
          <TextField
            label={t('students.email')}
            type="email"
            value={g.email}
            onChange={(e) => setG({ ...g, email: e.target.value })}
            maxLength={254}
          />
          <TextField
            label={t('guardian.occupation')}
            hint={t('common.optional')}
            value={g.occupation}
            onChange={(e) => setG({ ...g, occupation: e.target.value })}
            maxLength={120}
          />
          <div style={{ display: 'flex', gap: 12 }}>
            <Button type="submit" disabled={busy}>
              {t('common.save')}
            </Button>
            <Button variant="secondary" onClick={() => setMode('none')}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
