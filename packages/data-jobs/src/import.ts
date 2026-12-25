import { type Insertable, sql, type Kysely } from 'kysely';
import { type RegionDatabase, withTenant } from '@edusaas/db';
import {
  groupLabel,
  type GroupKind,
  type OrgType,
  resolveTerminology,
  type Terminology,
} from '@edusaas/domain';
import { csvLine } from './format';
import type { Trx } from './export';
import { readSheet, type SheetFormat } from './sheet';

/**
 * Bulk import of students (with up to two parents each) and staff (ADR 0007 §6).
 * Every row is validated against the tenant's data before anything is written;
 * valid rows are then inserted in batches, invalid ones go to the error report.
 */
export type ImportEntity = 'students' | 'staff';
export type ImportMode = 'validate' | 'import';

export interface ImportParams {
  entity: ImportEntity;
  mode: ImportMode;
  format: SheetFormat;
  fileKey: string;
  /** Rows without a branch column go here (required when the tenant has several branches). */
  branchId?: string | null;
  /** The importer may only write to branchId (their import permission is branch-scoped). */
  lockBranch?: boolean;
  /** Enrol imported students in this year (default: the current year, if any). */
  academicYearId?: string | null;
}

export interface ImportError {
  row: number;
  column: string;
  value: string;
  message: string;
}

export interface ImportResult {
  entity: ImportEntity;
  mode: ImportMode;
  total: number;
  valid: number;
  imported: number;
  failed: number;
  guardiansCreated: number;
  /** The first errors, for the screen; the full list is in the report. */
  errors: ImportError[];
  errorReportKey: string | null;
}

const BATCH = 500;
const SHOWN_ERRORS = 50;
/** Never written to the error report: shown as "(hidden)". */
const PRIVATE_COLUMNS = new Set(['medical_notes']);

const norm = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s_\-.]+/g, '');
const clean = (s: string | undefined) => (s ?? '').trim();
const key = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');

type Column = { name: string; aliases: string[]; max?: number };

const STUDENT_COLUMNS: Column[] = [
  { name: 'full_name', aliases: ['name', 'student name', 'student'], max: 200 },
  { name: 'admission_no', aliases: ['admission number', 'admission no', 'adm no'], max: 40 },
  { name: 'branch', aliases: ['campus'], max: 200 },
  { name: 'group', aliases: ['class / section', 'course / batch'], max: 400 },
  { name: 'roll_no', aliases: ['roll number', 'roll'], max: 20 },
  { name: 'date_of_birth', aliases: ['dob', 'birth date', 'date of birth'] },
  { name: 'gender', aliases: ['sex'] },
  { name: 'admitted_on', aliases: ['admission date', 'date of admission'] },
  { name: 'email', aliases: [], max: 254 },
  { name: 'phone', aliases: ['mobile'], max: 40 },
  { name: 'address', aliases: [], max: 500 },
  { name: 'blood_group', aliases: ['blood'] },
  { name: 'medical_notes', aliases: ['medical', 'allergies'], max: 2000 },
  ...[1, 2].flatMap((n) => [
    { name: `guardian${n}_name`, aliases: [`parent${n} name`, `parent ${n} name`], max: 200 },
    {
      name: `guardian${n}_relationship`,
      aliases: [`parent${n} relationship`, `parent ${n} relationship`],
    },
    { name: `guardian${n}_phone`, aliases: [`parent${n} phone`, `parent ${n} phone`], max: 40 },
    { name: `guardian${n}_email`, aliases: [`parent${n} email`, `parent ${n} email`], max: 254 },
  ]),
];

const STAFF_COLUMNS: Column[] = [
  { name: 'full_name', aliases: ['name', 'staff name'], max: 200 },
  { name: 'employee_no', aliases: ['employee number', 'employee id', 'emp no'], max: 40 },
  { name: 'branch', aliases: ['campus'], max: 200 },
  { name: 'designation', aliases: ['title', 'role'], max: 120 },
  { name: 'department', aliases: [], max: 200 },
  { name: 'email', aliases: [], max: 254 },
  { name: 'phone', aliases: ['mobile'], max: 40 },
  { name: 'date_of_birth', aliases: ['dob', 'birth date'] },
  { name: 'gender', aliases: ['sex'] },
  { name: 'joined_on', aliases: ['joining date', 'date of joining'] },
  { name: 'qualifications', aliases: ['qualification'], max: 2000 },
  { name: 'subjects', aliases: ['subject'], max: 1000 },
  { name: 'address', aliases: [], max: 500 },
];

/** Header row of the downloadable template, using the tenant's own words for group levels. */
export function importTemplateHeader(entity: ImportEntity, t: Terminology): string[] {
  if (entity === 'staff') return STAFF_COLUMNS.map((c) => c.name);
  const cols = STUDENT_COLUMNS.map((c) => c.name);
  const levels = t.hierarchy.map((k) => t.kinds[k].singular.toLowerCase());
  const i = cols.indexOf('group');
  cols.splice(i, 1, ...levels);
  return cols;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE = /^\+?[0-9][0-9 ()-]{5,18}[0-9]$/;
const BLOOD = new Set(['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']);
const RELATIONSHIPS = new Set(['mother', 'father', 'guardian', 'grandparent', 'sibling', 'other']);

export function parseGender(
  v: string,
): 'female' | 'male' | 'other' | 'undisclosed' | null | undefined {
  const s = v.trim().toLowerCase();
  if (!s) return null;
  if (['f', 'female', 'girl'].includes(s)) return 'female';
  if (['m', 'male', 'boy'].includes(s)) return 'male';
  if (['o', 'other', 'non-binary', 'nonbinary'].includes(s)) return 'other';
  if (['u', 'undisclosed', 'prefer not to say'].includes(s)) return 'undisclosed';
  return undefined;
}

/**
 * YYYY-MM-DD, or a day-first date (DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY) outside the US
 * and month-first (MM/DD/YYYY) in the US. null = empty, undefined = not a date.
 */
export function parseDate(v: string, country: string): string | null | undefined {
  const s = v.trim();
  if (!s) return null;
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (r) [y, m, d] = [Number(r[1]), Number(r[2]), Number(r[3])];
  else {
    r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
    if (!r) return undefined;
    const a = Number(r[1]);
    const b = Number(r[2]);
    y = Number(r[3]);
    [m, d] = country === 'US' ? [a, b] : [b, a];
  }
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d)
    return undefined;
  if (y < 1900 || y > 2100) return undefined;
  return date.toISOString().slice(0, 10);
}

const phoneKey = (p: string) => p.replace(/[^0-9]/g, '').slice(-10);

interface GroupRow {
  id: string;
  branch_id: string;
  parent_id: string | null;
  kind: GroupKind;
  name: string;
}

/** Every way a row may name a group: "6/A", "6 / A", "Class 6 / Section A", "Class 6 Section A". */
function groupKeys(groups: GroupRow[], t: Terminology): Map<string, Map<string, string | null>> {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const out = new Map<string, Map<string, string | null>>();
  for (const g of groups) {
    const chain: GroupRow[] = [];
    for (
      let c: GroupRow | undefined = g;
      c && chain.length < 20;
      c = c.parent_id ? byId.get(c.parent_id) : undefined
    )
      chain.unshift(c);
    const names = chain.map((c) => key(c.name));
    const labels = chain.map((c) => key(groupLabel(c.kind, c.name, t)));
    const m = out.get(g.branch_id) ?? new Map<string, string | null>();
    for (const k of new Set([names.join('/'), labels.join('/'), labels.join(' ')])) {
      // The same text naming two groups is ambiguous: remember that with null.
      m.set(k, m.has(k) && m.get(k) !== g.id ? null : g.id);
    }
    out.set(g.branch_id, m);
  }
  return out;
}

interface Context {
  tenantId: string;
  country: string;
  t: Terminology;
  branches: { id: string; name: string; code: string | null }[];
  defaultBranchId: string | null;
  lockBranch: boolean;
}

class RowErrors {
  readonly list: ImportError[] = [];
  readonly bad = new Set<number>();
  add(row: number, column: string, value: string, message: string) {
    this.list.push({
      row,
      column,
      value: PRIVATE_COLUMNS.has(column) ? '(hidden)' : value.slice(0, 200),
      message,
    });
    this.bad.add(row);
  }
}

/** Maps the header to known columns. Unknown columns are reported once and ignored. */
function mapHeader(header: string[], columns: Column[], extra: Record<string, string> = {}) {
  const lookup = new Map<string, string>();
  for (const c of columns) {
    lookup.set(norm(c.name), c.name);
    for (const a of c.aliases) lookup.set(norm(a), c.name);
  }
  for (const [alias, name] of Object.entries(extra)) lookup.set(norm(alias), name);
  const index = new Map<string, number>();
  const unknown: string[] = [];
  header.forEach((h, i) => {
    const name = lookup.get(norm(h));
    if (name && !index.has(name)) index.set(name, i);
    else if (h.trim()) unknown.push(h.trim());
  });
  return { index, unknown };
}

export async function runImport(
  db: Kysely<RegionDatabase>,
  tenantId: string,
  jobId: string,
  params: ImportParams,
  file: Uint8Array,
): Promise<{ result: ImportResult; report: string | null }> {
  const sys = <T>(fn: (trx: Trx) => Promise<T>) =>
    withTenant(db, { tenantId, actorType: 'system' }, fn);

  const base = await sys(async (trx) => {
    const tenant = await trx
      .selectFrom('app.tenant')
      .select(['org_type', 'country', 'terminology'])
      .executeTakeFirstOrThrow();
    const branches = await trx
      .selectFrom('app.branch')
      .select(['id', 'name', 'code'])
      .where('archived_at', 'is', null)
      .execute();
    return { tenant, branches };
  });
  const t = resolveTerminology(base.tenant.org_type as OrgType, base.tenant.terminology);
  const ctx: Context = {
    tenantId,
    country: base.tenant.country,
    t,
    branches: base.branches,
    defaultBranchId: params.branchId ?? (base.branches.length === 1 ? base.branches[0]!.id : null),
    lockBranch: !!params.lockBranch && !!params.branchId,
  };
  if (params.branchId && !base.branches.some((b) => b.id === params.branchId))
    throw new Error('The import branch was not found');

  const rows = readSheet(file, params.format);
  const header = rows[0] ?? [];
  const body = rows.slice(1);
  const errors = new RowErrors();

  const out =
    params.entity === 'students'
      ? await importStudents(sys, ctx, params, header, body, errors)
      : await importStaff(sys, ctx, params, header, body, errors);

  const nonEmpty = body.filter((r) => r.some((c) => c.trim() !== '')).length;
  errors.list.sort((a, b) => a.row - b.row);
  const report = errors.list.length
    ? csvLine(['row', 'column', 'value', 'message']) +
      errors.list.map((e) => csvLine([e.row, e.column, e.value, e.message])).join('')
    : null;
  return {
    result: {
      entity: params.entity,
      mode: params.mode,
      total: nonEmpty,
      valid: out.valid,
      imported: out.imported,
      failed: errors.bad.size,
      guardiansCreated: out.guardiansCreated,
      errors: errors.list.slice(0, SHOWN_ERRORS),
      errorReportKey: report ? importErrorsKey(tenantId, jobId) : null,
    },
    report,
  };
}

export const importFileKey = (tenantId: string, jobId: string, format: SheetFormat) =>
  `files/${tenantId}/imports/${jobId}.${format}`;
export const importErrorsKey = (tenantId: string, jobId: string) =>
  `files/${tenantId}/imports/${jobId}-errors.csv`;

type Sys = <T>(fn: (trx: Trx) => Promise<T>) => Promise<T>;

/** null = not given and no default; undefined = unknown; 'locked' = a branch the importer may not use. */
function resolveBranch(ctx: Context, value: string): string | null | undefined | 'locked' {
  if (!value) return ctx.defaultBranchId;
  const k = key(value);
  const id = ctx.branches.find((b) => key(b.name) === k || (b.code && key(b.code) === k))?.id;
  if (id && ctx.lockBranch && id !== ctx.defaultBranchId) return 'locked';
  return id;
}

/** Reserves `n` numbers from a per-tenant counter; returns the first. */
async function reserve(trx: Trx, counter: string, n: number): Promise<number> {
  const { rows } = await sql<{ value: string }>`
    insert into app.counter (tenant_id, key, value) values (app.current_tenant_id(), ${counter}, ${n})
    on conflict (tenant_id, key) do update set value = app.counter.value + ${n}
    returning value`.execute(trx);
  return Number(rows[0]!.value) - n + 1;
}

// ---------------------------------------------------------------- students

interface StudentRow {
  row: number;
  branchId: string;
  groupId: string;
  values: {
    full_name: string;
    admission_no: string | null;
    roll_no: string | null;
    date_of_birth: string | null;
    gender: ReturnType<typeof parseGender>;
    admitted_on: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    blood_group: string | null;
    medical_notes: string | null;
  };
  guardians: {
    name: string;
    relationship: string;
    phone: string | null;
    email: string | null;
  }[];
}

async function importStudents(
  sys: Sys,
  ctx: Context,
  params: ImportParams,
  header: string[],
  body: string[][],
  errors: RowErrors,
) {
  // Group columns may also be the tenant's level names ("class", "section", "course", "batch").
  const levelCols: Record<string, string> = {};
  for (const k of ctx.t.hierarchy) {
    levelCols[ctx.t.kinds[k].singular] = `level:${k}`;
    levelCols[k] = `level:${k}`;
  }
  const { index } = mapHeader(header, STUDENT_COLUMNS, levelCols);
  const has = (c: string) => index.has(c);
  if (!has('full_name')) errors.add(1, 'full_name', '', 'The file needs a full_name column');
  const levels = ctx.t.hierarchy.filter((k) => has(`level:${k}`));
  if (!has('group') && levels.length === 0)
    errors.add(
      1,
      'group',
      '',
      `The file needs a group column, or columns for ${ctx.t.hierarchy.map((k) => ctx.t.kinds[k].singular).join(' and ')}`,
    );
  if (errors.list.length) return { valid: 0, imported: 0, guardiansCreated: 0 };

  const pre = await sys(async (trx) => {
    const groups = (await trx
      .selectFrom('app.academic_group')
      .select(['id', 'branch_id', 'parent_id', 'kind', 'name'])
      .where('archived_at', 'is', null)
      .execute()) as GroupRow[];
    const admissionNos = await trx
      .selectFrom('app.student')
      .select('admission_no')
      .where('admission_no', 'is not', null)
      .execute();
    const guardians = await trx
      .selectFrom('app.guardian')
      .select(['id', 'phone', 'email'])
      .execute();
    const year = params.academicYearId
      ? await trx
          .selectFrom('app.academic_year')
          .select('id')
          .where('id', '=', params.academicYearId)
          .executeTakeFirst()
      : await trx
          .selectFrom('app.academic_year')
          .select('id')
          .where('is_current', '=', true)
          .executeTakeFirst();
    return { groups, admissionNos, guardians, yearId: year?.id ?? null };
  });
  if (params.academicYearId && !pre.yearId) throw new Error('The academic year was not found');
  const groupIndex = groupKeys(pre.groups, ctx.t);
  const takenAdmission = new Set(pre.admissionNos.map((a) => key(a.admission_no!)));
  const seenAdmission = new Map<string, number>();

  const valid: StudentRow[] = [];
  body.forEach((cells, i) => {
    const row = i + 2;
    if (cells.every((c) => c.trim() === '')) return;
    const get = (c: string) => (index.has(c) ? clean(cells[index.get(c)!]) : '');
    const before = errors.bad.size;
    const len = (c: string, max?: number) => {
      const v = get(c);
      if (max && v.length > max) errors.add(row, c, v, `Longer than ${max} characters`);
      return v || null;
    };

    const full_name = get('full_name');
    if (!full_name) errors.add(row, 'full_name', '', 'Name is required');
    else if (full_name.length > 200)
      errors.add(row, 'full_name', full_name, 'Longer than 200 characters');

    const branchVal = get('branch');
    const resolved = resolveBranch(ctx, branchVal);
    const branchId = resolved === 'locked' ? null : resolved;
    if (resolved === 'locked')
      errors.add(row, 'branch', branchVal, 'You can only import into your own branch');
    else if (branchId === undefined)
      errors.add(row, 'branch', branchVal, 'No branch with this name or code');
    else if (branchId === null)
      errors.add(row, 'branch', '', 'Say which branch (the organisation has several)');

    let groupText = get('group');
    let groupCol = 'group';
    if (!groupText && levels.length) {
      groupText = levels
        .map((k) => get(`level:${k}`))
        .filter(Boolean)
        .join(' / ');
      groupCol = levels.map((k) => ctx.t.kinds[k].singular.toLowerCase()).join(' / ');
    }
    let groupId: string | null | undefined;
    if (!groupText) errors.add(row, groupCol, '', 'Which group the student is in is required');
    else if (branchId) {
      const k = key(groupText).replace(/\s*[/>]\s*/g, '/');
      const m = groupIndex.get(branchId);
      groupId = m?.get(k) ?? m?.get(k.replace(/\//g, ' '));
      if (groupId === undefined)
        errors.add(row, groupCol, groupText, 'No such group in this branch');
      else if (groupId === null)
        errors.add(
          row,
          groupCol,
          groupText,
          'More than one group has this name; use the full path',
        );
    }

    const admission_no = len('admission_no', 40);
    if (admission_no) {
      const k = key(admission_no);
      if (takenAdmission.has(k))
        errors.add(
          row,
          'admission_no',
          admission_no,
          'A student with this admission number already exists',
        );
      else if (seenAdmission.has(k))
        errors.add(
          row,
          'admission_no',
          admission_no,
          `Same admission number as row ${seenAdmission.get(k)}`,
        );
      else seenAdmission.set(k, row);
    }

    const date = (c: string) => {
      const v = get(c);
      const d = parseDate(v, ctx.country);
      if (d === undefined)
        errors.add(
          row,
          c,
          v,
          ctx.country === 'US' ? 'Use YYYY-MM-DD or MM/DD/YYYY' : 'Use YYYY-MM-DD or DD/MM/YYYY',
        );
      return d ?? null;
    };
    const date_of_birth = date('date_of_birth');
    if (date_of_birth && date_of_birth > new Date().toISOString().slice(0, 10))
      errors.add(row, 'date_of_birth', date_of_birth, 'Date of birth is in the future');
    const admitted_on = date('admitted_on');

    const genderVal = get('gender');
    const gender = parseGender(genderVal);
    if (gender === undefined)
      errors.add(row, 'gender', genderVal, 'Use female, male, other or undisclosed');

    const email = len('email', 254);
    if (email && !EMAIL.test(email)) errors.add(row, 'email', email, 'Not an email address');
    const phone = len('phone', 40);
    if (phone && !PHONE.test(phone)) errors.add(row, 'phone', phone, 'Not a phone number');
    const blood = get('blood_group').toUpperCase().replace(/\s+/g, '').replace('VE', '');
    const blood_group = blood ? (BLOOD.has(blood) ? blood : undefined) : null;
    if (blood_group === undefined)
      errors.add(row, 'blood_group', get('blood_group'), 'Use A+, A-, B+, B-, AB+, AB-, O+ or O-');

    const guardians: StudentRow['guardians'] = [];
    for (const n of [1, 2]) {
      const name = get(`guardian${n}_name`);
      const gPhone = get(`guardian${n}_phone`);
      const gEmail = get(`guardian${n}_email`);
      const rel = get(`guardian${n}_relationship`).toLowerCase() || 'guardian';
      if (!name && !gPhone && !gEmail) continue;
      if (!name)
        errors.add(
          row,
          `guardian${n}_name`,
          '',
          'Parent name is required when a phone or email is given',
        );
      if (!gPhone && !gEmail)
        errors.add(row, `guardian${n}_phone`, '', 'Give a phone number or email for the parent');
      if (gPhone && !PHONE.test(gPhone))
        errors.add(row, `guardian${n}_phone`, gPhone, 'Not a phone number');
      if (gEmail && !EMAIL.test(gEmail))
        errors.add(row, `guardian${n}_email`, gEmail, 'Not an email address');
      if (!RELATIONSHIPS.has(rel))
        errors.add(
          row,
          `guardian${n}_relationship`,
          rel,
          'Use mother, father, guardian, grandparent, sibling or other',
        );
      if (name.length > 200)
        errors.add(row, `guardian${n}_name`, name, 'Longer than 200 characters');
      guardians.push({ name, relationship: rel, phone: gPhone || null, email: gEmail || null });
    }

    const values = {
      full_name,
      admission_no,
      roll_no: len('roll_no', 20),
      date_of_birth,
      gender: gender ?? null,
      admitted_on,
      email,
      phone,
      address: len('address', 500),
      blood_group: blood_group ?? null,
      medical_notes: len('medical_notes', 2000),
    };
    if (errors.bad.size === before && branchId && groupId)
      valid.push({ row, branchId, groupId, values, guardians });
  });

  if (params.mode === 'validate') return { valid: valid.length, imported: 0, guardiansCreated: 0 };

  // Parents already known (by phone or email) are reused, so siblings share one record.
  const byPhone = new Map<string, string>();
  const byEmail = new Map<string, string>();
  for (const g of pre.guardians) {
    if (g.phone) byPhone.set(phoneKey(g.phone), g.id);
    if (g.email) byEmail.set(g.email.toLowerCase(), g.id);
  }
  let imported = 0;
  let guardiansCreated = 0;
  const today = new Date().toISOString().slice(0, 10);
  for (let i = 0; i < valid.length; i += BATCH) {
    const batch = valid.slice(i, i + BATCH);
    const snapshot = { phone: new Map(byPhone), email: new Map(byEmail) };
    try {
      const created = await sys(async (trx) => {
        const needNumbers = batch.filter((r) => !r.values.admission_no).length;
        let next = needNumbers ? await reserve(trx, 'admission_no', needNumbers) : 0;
        const students = await trx
          .insertInto('app.student')
          .values(
            batch.map((r) => ({
              tenant_id: ctx.tenantId,
              branch_id: r.branchId,
              group_id: r.groupId,
              ...r.values,
              admission_no: r.values.admission_no ?? String(next++),
              admitted_on: r.values.admitted_on ?? today,
            })),
          )
          .returning('id')
          .execute();
        if (pre.yearId)
          await trx
            .insertInto('app.student_enrolment')
            .values(
              batch.map((r, j) => ({
                tenant_id: ctx.tenantId,
                student_id: students[j]!.id,
                academic_year_id: pre.yearId!,
                group_id: r.groupId,
                roll_no: r.values.roll_no,
                started_on: r.values.admitted_on ?? today,
              })),
            )
            .execute();
        // Parents new to the tenant are inserted together; one record per phone or email.
        const pending = new Map<
          string,
          { full_name: string; phone: string | null; email: string | null }
        >();
        const pendingKey = (g: StudentRow['guardians'][number]) =>
          g.phone ? `p:${phoneKey(g.phone)}` : `e:${g.email!.toLowerCase()}`;
        const known = (g: StudentRow['guardians'][number]) =>
          (g.phone && byPhone.get(phoneKey(g.phone))) ||
          (g.email && byEmail.get(g.email.toLowerCase())) ||
          null;
        for (const r of batch)
          for (const g of r.guardians)
            if (!known(g) && !pending.has(pendingKey(g)))
              pending.set(pendingKey(g), { full_name: g.name, phone: g.phone, email: g.email });
        const pendingList = [...pending.entries()];
        if (pendingList.length) {
          const ids = await trx
            .insertInto('app.guardian')
            .values(pendingList.map(([, v]) => ({ tenant_id: ctx.tenantId, ...v })))
            .returning('id')
            .execute();
          pendingList.forEach(([, v], n) => {
            if (v.phone) byPhone.set(phoneKey(v.phone), ids[n]!.id);
            if (v.email) byEmail.set(v.email.toLowerCase(), ids[n]!.id);
          });
        }
        const links: {
          tenant_id: string;
          student_id: string;
          guardian_id: string;
          relationship: never;
          is_primary: boolean;
        }[] = [];
        for (const [j, r] of batch.entries()) {
          for (const [gi, g] of r.guardians.entries()) {
            const id = known(g)!;
            if (!links.some((l) => l.student_id === students[j]!.id && l.guardian_id === id))
              links.push({
                tenant_id: ctx.tenantId,
                student_id: students[j]!.id,
                guardian_id: id,
                relationship: g.relationship as never,
                is_primary: gi === 0,
              });
          }
        }
        const newGuardians = pendingList.length;
        if (links.length) await trx.insertInto('app.student_guardian').values(links).execute();
        return { students: students.length, guardians: newGuardians };
      });
      imported += created.students;
      guardiansCreated += created.guardians;
    } catch (e) {
      // Someone added a clashing admission number meanwhile: report the batch, keep going.
      const msg =
        (e as { code?: string }).code === '23505'
          ? 'Not imported: an admission number in this batch was taken meanwhile. Re-run the import for these rows'
          : 'Not imported: the database refused this batch';
      for (const r of batch) errors.add(r.row, 'admission_no', r.values.admission_no ?? '', msg);
      // Parent ids created in the rolled-back batch must not be reused.
      byPhone.clear();
      byEmail.clear();
      for (const [k, v] of snapshot.phone) byPhone.set(k, v);
      for (const [k, v] of snapshot.email) byEmail.set(k, v);
    }
  }
  return { valid: valid.length, imported, guardiansCreated };
}

// ---------------------------------------------------------------- staff

async function importStaff(
  sys: Sys,
  ctx: Context,
  params: ImportParams,
  header: string[],
  body: string[][],
  errors: RowErrors,
) {
  const { index } = mapHeader(header, STAFF_COLUMNS);
  if (!index.has('full_name')) {
    errors.add(1, 'full_name', '', 'The file needs a full_name column');
    return { valid: 0, imported: 0, guardiansCreated: 0 };
  }
  const pre = await sys(async (trx) => ({
    employeeNos: await trx
      .selectFrom('app.staff')
      .select('employee_no')
      .where('employee_no', 'is not', null)
      .execute(),
    departments: await trx
      .selectFrom('app.department')
      .select(['id', 'branch_id', 'name'])
      .execute(),
    subjects: await trx.selectFrom('app.subject').select(['id', 'name', 'code']).execute(),
  }));
  const taken = new Set(pre.employeeNos.map((e) => key(e.employee_no!)));
  const seen = new Map<string, number>();
  const subjectByKey = new Map<string, string>();
  for (const s of pre.subjects) {
    subjectByKey.set(key(s.name), s.id);
    if (s.code) subjectByKey.set(key(s.code), s.id);
  }

  const valid: {
    row: number;
    values: Omit<Insertable<RegionDatabase['app.staff']>, 'tenant_id'>;
    subjects: string[];
  }[] = [];
  body.forEach((cells, i) => {
    const row = i + 2;
    if (cells.every((c) => c.trim() === '')) return;
    const get = (c: string) => (index.has(c) ? clean(cells[index.get(c)!]) : '');
    const before = errors.bad.size;
    const len = (c: string, max: number) => {
      const v = get(c);
      if (v.length > max) errors.add(row, c, v, `Longer than ${max} characters`);
      return v || null;
    };
    const full_name = get('full_name');
    if (!full_name) errors.add(row, 'full_name', '', 'Name is required');
    const branchVal = get('branch');
    const resolved = resolveBranch(ctx, branchVal);
    const branchId = resolved === 'locked' ? null : resolved;
    if (resolved === 'locked')
      errors.add(row, 'branch', branchVal, 'You can only import into your own branch');
    else if (branchId === undefined)
      errors.add(row, 'branch', branchVal, 'No branch with this name or code');
    else if (branchId === null)
      errors.add(row, 'branch', '', 'Say which branch (the organisation has several)');
    const employee_no = len('employee_no', 40);
    if (employee_no) {
      const k = key(employee_no);
      if (taken.has(k))
        errors.add(
          row,
          'employee_no',
          employee_no,
          'A staff member with this employee number already exists',
        );
      else if (seen.has(k))
        errors.add(row, 'employee_no', employee_no, `Same employee number as row ${seen.get(k)}`);
      else seen.set(k, row);
    }
    const deptVal = get('department');
    let department_id: string | null = null;
    if (deptVal && branchId) {
      const d = pre.departments.find(
        (x) => x.branch_id === branchId && key(x.name) === key(deptVal),
      );
      if (!d) errors.add(row, 'department', deptVal, 'No such department in this branch');
      else department_id = d.id;
    }
    const date = (c: string) => {
      const v = get(c);
      const d = parseDate(v, ctx.country);
      if (d === undefined)
        errors.add(
          row,
          c,
          v,
          ctx.country === 'US' ? 'Use YYYY-MM-DD or MM/DD/YYYY' : 'Use YYYY-MM-DD or DD/MM/YYYY',
        );
      return d ?? null;
    };
    const genderVal = get('gender');
    const gender = parseGender(genderVal);
    if (gender === undefined)
      errors.add(row, 'gender', genderVal, 'Use female, male, other or undisclosed');
    const email = len('email', 254);
    if (email && !EMAIL.test(email)) errors.add(row, 'email', email, 'Not an email address');
    const phone = len('phone', 40);
    if (phone && !PHONE.test(phone)) errors.add(row, 'phone', phone, 'Not a phone number');
    const subjects: string[] = [];
    for (const s of get('subjects')
      .split(/[;,]/)
      .map((x) => x.trim())
      .filter(Boolean)) {
      const id = subjectByKey.get(key(s));
      if (!id) errors.add(row, 'subjects', s, 'No subject with this name or code');
      else if (!subjects.includes(id)) subjects.push(id);
    }
    const values = {
      branch_id: branchId ?? '',
      department_id,
      full_name,
      employee_no,
      designation: len('designation', 120),
      email,
      phone,
      date_of_birth: date('date_of_birth'),
      gender: gender ?? null,
      joined_on: date('joined_on'),
      qualifications: len('qualifications', 2000),
      address: len('address', 500),
    };
    if (errors.bad.size === before && branchId) valid.push({ row, values, subjects });
  });

  if (params.mode === 'validate') return { valid: valid.length, imported: 0, guardiansCreated: 0 };
  let imported = 0;
  for (let i = 0; i < valid.length; i += BATCH) {
    const batch = valid.slice(i, i + BATCH);
    try {
      imported += await sys(async (trx) => {
        const rows = await trx
          .insertInto('app.staff')
          .values(batch.map((r) => ({ tenant_id: ctx.tenantId, ...r.values })))
          .returning('id')
          .execute();
        const links = batch.flatMap((r, j) =>
          r.subjects.map((subject_id) => ({
            tenant_id: ctx.tenantId,
            staff_id: rows[j]!.id,
            subject_id,
          })),
        );
        if (links.length) await trx.insertInto('app.staff_subject').values(links).execute();
        return rows.length;
      });
    } catch (e) {
      const msg =
        (e as { code?: string }).code === '23505'
          ? 'Not imported: an employee number in this batch was taken meanwhile. Re-run the import for these rows'
          : 'Not imported: the database refused this batch';
      for (const r of batch) errors.add(r.row, 'employee_no', r.values.employee_no ?? '', msg);
    }
  }
  return { valid: valid.length, imported, guardiansCreated: 0 };
}
