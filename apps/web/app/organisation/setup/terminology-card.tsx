'use client';

import { type FormEvent, useState } from 'react';
import {
  DEFAULT_TERMINOLOGY,
  type GroupKind,
  groupDisplayName,
  type KindTerm,
  type LabelStyle,
  type OrgType,
  type Terminology,
  type TerminologyOverrides,
  type Word,
} from '@edusaas/domain';
import { t } from '@edusaas/i18n';
import { Alert, Button, Card, SelectField, TextField } from '@edusaas/ui';
import { type Structure, useAction } from '../../../lib/org';
import { type CurrentTenant, regionApi } from '../../../lib/tenant';

const WORDS = ['student', 'guardian', 'staff', 'academicYear', 'term'] as const;
type WordKey = (typeof WORDS)[number];

/** Sample names per level, for the preview line. */
const SAMPLE: Record<GroupKind, string> = {
  class: '6',
  section: 'A',
  department_programme: 'Engineering',
  programme: 'B.Sc. Physics',
  semester: '3',
  course: 'JEE 2027',
  batch: 'Morning',
};

/** Only what differs from the organisation type's defaults is stored. */
function diff(orgType: OrgType, terms: Terminology): TerminologyOverrides {
  const base = DEFAULT_TERMINOLOGY[orgType] ?? DEFAULT_TERMINOLOGY.school;
  const out: TerminologyOverrides = {};
  for (const k of terms.hierarchy) {
    const a = terms.kinds[k];
    const b = base.kinds[k];
    const d: Partial<KindTerm> = {};
    if (a.singular !== b.singular) d.singular = a.singular;
    if (a.plural !== b.plural) d.plural = a.plural;
    if (a.style !== b.style) d.style = a.style;
    if (Object.keys(d).length) (out.kinds ??= {})[k] = d;
  }
  for (const w of WORDS) {
    const d: Partial<Word> = {};
    if (terms[w].singular !== base[w].singular) d.singular = terms[w].singular;
    if (terms[w].plural !== base[w].plural) d.plural = terms[w].plural;
    if (Object.keys(d).length) out[w] = d;
  }
  return out;
}

/** What the organisation calls its levels and people: one setting changes every screen. */
export function TerminologyCard({
  tenant,
  structure,
  onSaved,
}: {
  tenant: CurrentTenant;
  structure: Structure;
  onSaved: () => unknown;
}) {
  const [terms, setTerms] = useState<Terminology>(structure.terminology);
  const { notice, error, busy, run } = useAction();
  const orgType = structure.orgType;

  const setKind = (k: GroupKind, patch: Partial<KindTerm>) =>
    setTerms((s) => ({ ...s, kinds: { ...s.kinds, [k]: { ...s.kinds[k], ...patch } } }));
  const setWord = (w: WordKey, patch: Partial<Word>) =>
    setTerms((s) => ({ ...s, [w]: { ...s[w], ...patch } }));

  const save = (e: FormEvent) => {
    e.preventDefault();
    void run(
      () =>
        regionApi(tenant, '/v1/tenant/terminology', {
          method: 'PATCH',
          body: diff(orgType, terms),
        }),
      t('setup.terms.saved'),
      onSaved,
    );
  };
  const reset = () => setTerms(DEFAULT_TERMINOLOGY[orgType] ?? DEFAULT_TERMINOLOGY.school);
  const preview = groupDisplayName(
    terms.hierarchy.map((k) => ({ kind: k, name: SAMPLE[k] })),
    terms,
  );
  const styles: { value: LabelStyle; label: string }[] = [
    { value: 'prefix', label: t('setup.terms.style.prefix') },
    { value: 'suffix', label: t('setup.terms.style.suffix') },
    { value: 'none', label: t('setup.terms.style.none') },
  ];

  return (
    <Card title={t('setup.terms.title')}>
      <p>{t('setup.terms.intro')}</p>
      <form onSubmit={save}>
        <fieldset style={{ border: 'none', padding: 0 }}>
          <legend style={{ fontWeight: 700, marginBottom: 8 }}>{t('setup.terms.levels')}</legend>
          {terms.hierarchy.map((k, i) => (
            <div
              key={k}
              style={{
                display: 'grid',
                gap: 12,
                gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              }}
            >
              <TextField
                label={t('setup.terms.level', { n: i + 1 })}
                value={terms.kinds[k].singular}
                maxLength={40}
                required
                onChange={(e) => setKind(k, { singular: e.target.value })}
              />
              <TextField
                label={t('setup.terms.plural')}
                value={terms.kinds[k].plural}
                maxLength={40}
                required
                onChange={(e) => setKind(k, { plural: e.target.value })}
              />
              <SelectField
                label={t('setup.terms.style')}
                value={terms.kinds[k].style}
                options={styles}
                onChange={(e) => setKind(k, { style: e.target.value as LabelStyle })}
              />
            </div>
          ))}
        </fieldset>
        <p aria-live="polite">
          {t('setup.terms.preview')} <strong>{preview}</strong>
        </p>
        <fieldset style={{ border: 'none', padding: 0 }}>
          <legend style={{ fontWeight: 700, marginBottom: 8 }}>{t('setup.terms.people')}</legend>
          {WORDS.map((w) => (
            <div
              key={w}
              style={{
                display: 'grid',
                gap: 12,
                gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))',
              }}
            >
              <TextField
                label={t(`setup.terms.word.${w}`)}
                value={terms[w].singular}
                maxLength={40}
                required
                onChange={(e) => setWord(w, { singular: e.target.value })}
              />
              <TextField
                label={t('setup.terms.plural')}
                value={terms[w].plural}
                maxLength={40}
                required
                onChange={(e) => setWord(w, { plural: e.target.value })}
              />
            </div>
          ))}
        </fieldset>
        <div role="status" aria-live="polite">
          {notice && <Alert tone="success">{notice}</Alert>}
        </div>
        {error && <Alert tone="error">{error}</Alert>}
        <div style={{ display: 'flex', gap: 12 }}>
          <Button type="submit" disabled={busy}>
            {t('common.save')}
          </Button>
          <Button variant="secondary" onClick={reset}>
            {t('setup.terms.reset')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
