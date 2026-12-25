import { t } from '@edusaas/i18n';

export const RELATIONSHIPS = [
  'mother',
  'father',
  'guardian',
  'grandparent',
  'sibling',
  'other',
] as const;
export const GENDERS = ['female', 'male', 'other', 'undisclosed'] as const;

export const genderOptions = () => [
  { value: '', label: t('common.notSet') },
  ...GENDERS.map((v) => ({ value: v, label: t(`people.gender.${v}`) })),
];

export const relationshipOptions = () =>
  RELATIONSHIPS.map((v) => ({ value: v, label: t(`people.relationship.${v}`) }));

export const genderText = (g: string | null) =>
  g && (GENDERS as readonly string[]).includes(g)
    ? t(`people.gender.${g as (typeof GENDERS)[number]}`)
    : '—';

export const relationshipText = (r: string) =>
  (RELATIONSHIPS as readonly string[]).includes(r)
    ? t(`people.relationship.${r as (typeof RELATIONSHIPS)[number]}`)
    : r;

export const fileSize = (n: number) =>
  n < 1024 * 1024
    ? `${Math.max(1, Math.round(n / 1024))} KB`
    : `${(n / 1024 / 1024).toFixed(1)} MB`;

export const DOCUMENT_CATEGORIES = [
  'photo',
  'id_proof',
  'address_proof',
  'previous_marksheet',
  'transfer_certificate',
  'medical',
  'qualification',
  'consent_form',
  'other',
] as const;
export const categoryOptions = () =>
  DOCUMENT_CATEGORIES.map((c) => ({ value: c, label: t(`people.doc.${c}`) }));
export const categoryText = (c: string) =>
  (DOCUMENT_CATEGORIES as readonly string[]).includes(c)
    ? t(`people.doc.${c as (typeof DOCUMENT_CATEGORIES)[number]}`)
    : c;
