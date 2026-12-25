/**
 * Terminology by organisation type (ADR 0007 §1). Schools, colleges, coaching
 * centres, tuition academies and individual teachers share one group entity;
 * these maps decide what each level is called and how a group's name reads,
 * so a school shows "Class 6 Section A" and an institute "JEE 2027 Morning Batch".
 */
export const ORG_TYPES = ['school', 'college', 'coaching', 'tuition', 'individual'] as const;
export type OrgType = (typeof ORG_TYPES)[number];

export const GROUP_KINDS = [
  'class',
  'section',
  'department_programme',
  'programme',
  'semester',
  'course',
  'batch',
] as const;
export type GroupKind = (typeof GROUP_KINDS)[number];

/** prefix: "Class 6"; suffix: "Morning Batch"; none: the name alone ("JEE 2027"). */
export type LabelStyle = 'prefix' | 'suffix' | 'none';

export interface KindTerm {
  singular: string;
  plural: string;
  style: LabelStyle;
}

export interface Word {
  singular: string;
  plural: string;
}

export interface Terminology {
  /** Group kinds from the top of the hierarchy down. */
  hierarchy: readonly GroupKind[];
  kinds: Record<GroupKind, KindTerm>;
  student: Word;
  guardian: Word;
  staff: Word;
  academicYear: Word;
  term: Word;
  /** Individual teachers: batches only, no branches, rooms or admissions in the navigation. */
  lite: boolean;
}

const KIND_DEFAULTS: Record<GroupKind, KindTerm> = {
  class: { singular: 'Class', plural: 'Classes', style: 'prefix' },
  section: { singular: 'Section', plural: 'Sections', style: 'prefix' },
  department_programme: { singular: 'Programme', plural: 'Programmes', style: 'none' },
  programme: { singular: 'Programme', plural: 'Programmes', style: 'none' },
  semester: { singular: 'Semester', plural: 'Semesters', style: 'prefix' },
  course: { singular: 'Course', plural: 'Courses', style: 'none' },
  batch: { singular: 'Batch', plural: 'Batches', style: 'suffix' },
};

const BASE = {
  student: { singular: 'Student', plural: 'Students' },
  guardian: { singular: 'Parent', plural: 'Parents' },
  staff: { singular: 'Staff member', plural: 'Staff' },
  academicYear: { singular: 'Academic year', plural: 'Academic years' },
  term: { singular: 'Term', plural: 'Terms' },
};

export const DEFAULT_TERMINOLOGY: Record<OrgType, Terminology> = {
  school: { ...BASE, hierarchy: ['class', 'section'], kinds: KIND_DEFAULTS, lite: false },
  college: {
    ...BASE,
    hierarchy: ['programme', 'semester', 'batch'],
    kinds: { ...KIND_DEFAULTS, batch: { singular: 'Batch', plural: 'Batches', style: 'prefix' } },
    term: { singular: 'Semester', plural: 'Semesters' },
    lite: false,
  },
  coaching: {
    ...BASE,
    hierarchy: ['course', 'batch'],
    kinds: KIND_DEFAULTS,
    academicYear: { singular: 'Session', plural: 'Sessions' },
    lite: false,
  },
  tuition: {
    ...BASE,
    hierarchy: ['course', 'batch'],
    kinds: KIND_DEFAULTS,
    academicYear: { singular: 'Session', plural: 'Sessions' },
    lite: false,
  },
  individual: {
    ...BASE,
    hierarchy: ['batch'],
    kinds: KIND_DEFAULTS,
    academicYear: { singular: 'Session', plural: 'Sessions' },
    staff: { singular: 'Teacher', plural: 'Teachers' },
    lite: true,
  },
};

const WORD_KEYS = ['student', 'guardian', 'staff', 'academicYear', 'term'] as const;
const MAX_LABEL = 40;

const cleanLabel = (v: unknown): string | null =>
  typeof v === 'string' && v.trim().length > 0 && v.trim().length <= MAX_LABEL ? v.trim() : null;

/** Tenant overrides, as stored in tenant.terminology: only known keys and short strings survive. */
export interface TerminologyOverrides {
  kinds?: Partial<Record<GroupKind, Partial<KindTerm>>>;
  student?: Partial<Word>;
  guardian?: Partial<Word>;
  staff?: Partial<Word>;
  academicYear?: Partial<Word>;
  term?: Partial<Word>;
}

export function sanitizeOverrides(raw: unknown): TerminologyOverrides {
  if (!raw || typeof raw !== 'object') return {};
  const r = raw as Record<string, unknown>;
  const out: TerminologyOverrides = {};
  if (r.kinds && typeof r.kinds === 'object') {
    const kinds: Partial<Record<GroupKind, Partial<KindTerm>>> = {};
    for (const k of GROUP_KINDS) {
      const v = (r.kinds as Record<string, unknown>)[k];
      if (!v || typeof v !== 'object') continue;
      const o = v as Record<string, unknown>;
      const term: Partial<KindTerm> = {};
      const singular = cleanLabel(o.singular);
      const plural = cleanLabel(o.plural);
      if (singular) term.singular = singular;
      if (plural) term.plural = plural;
      if (o.style === 'prefix' || o.style === 'suffix' || o.style === 'none') term.style = o.style;
      if (Object.keys(term).length) kinds[k] = term;
    }
    if (Object.keys(kinds).length) out.kinds = kinds;
  }
  for (const w of WORD_KEYS) {
    const v = r[w];
    if (!v || typeof v !== 'object') continue;
    const o = v as Record<string, unknown>;
    const word: Partial<Word> = {};
    const singular = cleanLabel(o.singular);
    const plural = cleanLabel(o.plural);
    if (singular) word.singular = singular;
    if (plural) word.plural = plural;
    if (Object.keys(word).length) out[w] = word;
  }
  return out;
}

/** The org type's terminology with the tenant's overrides applied. */
export function resolveTerminology(orgType: OrgType, overrides?: unknown): Terminology {
  const base = DEFAULT_TERMINOLOGY[orgType] ?? DEFAULT_TERMINOLOGY.school;
  const o = sanitizeOverrides(overrides);
  const kinds = { ...base.kinds };
  for (const k of GROUP_KINDS) if (o.kinds?.[k]) kinds[k] = { ...kinds[k], ...o.kinds[k] };
  const words = Object.fromEntries(
    WORD_KEYS.map((w) => [w, { ...base[w], ...(o[w] ?? {}) }]),
  ) as Pick<Terminology, (typeof WORD_KEYS)[number]>;
  return { ...base, ...words, kinds };
}

/** One level's label: "Class 6", "Morning Batch", "JEE 2027". A name that already carries the label keeps it once. */
export function groupLabel(kind: GroupKind, name: string, t: Terminology): string {
  const term = t.kinds[kind];
  const n = name.trim();
  if (!term || term.style === 'none') return n;
  const label = term.singular;
  const lower = n.toLowerCase();
  const l = label.toLowerCase();
  if (term.style === 'prefix')
    return lower.startsWith(`${l} `) || lower === l ? n : `${label} ${n}`;
  return lower.endsWith(` ${l}`) || lower === l ? n : `${n} ${label}`;
}

/** A group's full name from the top of its chain: "Class 6 Section A", "JEE 2027 Morning Batch". */
export function groupDisplayName(
  chain: readonly { kind: GroupKind; name: string }[],
  t: Terminology,
): string {
  return chain.map((g) => groupLabel(g.kind, g.name, t)).join(' ');
}

/** May a group of `child` kind sit under `parent` (null = top level) in this org type? */
export function kindAllowed(t: Terminology, parent: GroupKind | null, child: GroupKind): boolean {
  const ci = t.hierarchy.indexOf(child);
  if (ci < 0) return false;
  if (parent === null) return true;
  const pi = t.hierarchy.indexOf(parent);
  return pi >= 0 && pi < ci;
}

/** Kinds that may be created under `parent` (null = top level). */
export function childKinds(t: Terminology, parent: GroupKind | null): GroupKind[] {
  return t.hierarchy.filter((k) => kindAllowed(t, parent, k));
}
