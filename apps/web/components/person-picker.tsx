'use client';

import { useId, useState } from 'react';
import { t } from '@edusaas/i18n';
import { Button, TextField } from '@edusaas/ui';
import { describeError } from '../lib/errors';
import { regionApi, type CurrentTenant } from '../lib/tenant';

export interface PersonHit {
  kind: 'student' | 'staff';
  id: string;
  name: string;
  detail: string | null;
}

/**
 * Finds a student (by name or admission number) or a staff member (by name or employee
 * number) and hands the choice back. A plain search box and a list of buttons, so it
 * works with a keyboard and a screen reader at any width.
 */
export function PersonPicker({
  tenant,
  kinds = ['student'],
  label,
  onPick,
  branchId,
}: {
  tenant: CurrentTenant;
  kinds?: ('student' | 'staff')[];
  label: string;
  onPick: (p: PersonHit) => void;
  branchId?: string;
}) {
  const id = useId();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<PersonHit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const search = async () => {
    if (!q.trim()) return;
    setBusy(true);
    try {
      const enc = encodeURIComponent(q.trim());
      const scope = branchId ? `&branchId=${branchId}` : '';
      const out: PersonHit[] = [];
      if (kinds.includes('student')) {
        const r = await regionApi<{
          students: { id: string; fullName: string; admissionNo: string | null; group: string }[];
        }>(tenant, `/v1/students?q=${enc}&limit=20${scope}`);
        out.push(
          ...r.students.map((s) => ({
            kind: 'student' as const,
            id: s.id,
            name: s.fullName,
            detail: [s.group, s.admissionNo].filter(Boolean).join(' · ') || null,
          })),
        );
      }
      if (kinds.includes('staff')) {
        const r = await regionApi<
          { id: string; fullName: string; employeeNo: string | null; designation: string | null }[]
        >(tenant, `/v1/staff?q=${enc}${scope}`);
        out.push(
          ...r.slice(0, 20).map((s) => ({
            kind: 'staff' as const,
            id: s.id,
            name: s.fullName,
            detail: [s.designation, s.employeeNo].filter(Boolean).join(' · ') || null,
          })),
        );
      }
      setHits(out);
      setError(null);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      {/* Not a form: the picker sits inside other forms, and forms cannot nest. */}
      <div
        role="search"
        aria-label={label}
        style={{ display: 'flex', gap: 8, alignItems: 'flex-end', flexWrap: 'wrap' }}
      >
        <TextField
          label={label}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // Enter searches here instead of submitting the surrounding form.
            if (e.key === 'Enter') {
              e.preventDefault();
              void search();
            }
          }}
          style={{ minWidth: 0, flex: '1 1 200px' }}
        />
        <Button
          variant="secondary"
          disabled={busy}
          onClick={() => void search()}
          style={{ marginBottom: 16 }}
        >
          {t('picker.search')}
        </Button>
      </div>
      {error && <p role="alert">{error}</p>}
      <div aria-live="polite" id={`${id}-results`}>
        {hits && !hits.length && <p>{t('picker.none')}</p>}
        {hits && hits.length > 0 && (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'grid', gap: 4 }}>
            {hits.map((h) => (
              <li key={`${h.kind}:${h.id}`}>
                <Button
                  variant="secondary"
                  onClick={() => {
                    onPick(h);
                    setHits(null);
                    setQ('');
                  }}
                  style={{ width: '100%', textAlign: 'left' }}
                >
                  {h.name}
                  {h.detail && ` · ${h.detail}`}
                  {kinds.length > 1 && ` (${t(`picker.${h.kind}`)})`}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
