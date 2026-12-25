import { sql, type Transaction } from 'kysely';
import type { RegionDatabase } from '@edusaas/db';
import { csvLine, jsonLine } from './format';
import { textEntry, type WrittenEntry, type ZipEntry } from './zip';

export type Trx = Transaction<RegionDatabase>;

const PAGE = 1000;
export const EXPORT_FORMAT_VERSION = 1;

/** Members' accounts without sign-in secrets (password hash, MFA, passkeys, sessions: never exported). */
const ACCOUNT_COLUMNS = [
  'id',
  'person_id',
  'display_name',
  'email',
  'phone',
  'status',
  'created_at',
];

interface Source {
  /** Name in the archive, e.g. app.student. */
  name: string;
  columns: string[];
  /** Rows, page by page, in a stable order. */
  page(trx: Trx, offset: number): Promise<Record<string, unknown>[]>;
}

export interface ExportTable {
  name: string;
  rows: number;
  files: WrittenEntry[];
}

export interface ExportManifest {
  format: 'edusaas-export';
  formatVersion: number;
  kind: 'tenant_export' | 'person_export';
  tenantId: string;
  subjectUserId?: string;
  generatedAt: string;
  tables: ExportTable[];
}

/** Columns never exported: secrets that would let someone forge the tenant's codes. */
const SECRET_COLUMNS: Record<string, readonly string[]> = { tenant: ['scan_secret'] };

/** Every app table with a tenant_id column that this role can read (RLS limits it to the tenant). */
async function tenantSources(trx: Trx): Promise<Source[]> {
  const { rows } = await sql<{ table_name: string; columns: string[] }>`
    select c.table_name, array_agg(c.column_name::text order by c.ordinal_position) as columns
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'app' and t.table_type = 'BASE TABLE'
      and exists (select 1 from information_schema.columns k
                  where k.table_schema = 'app' and k.table_name = c.table_name and k.column_name = 'tenant_id')
    group by c.table_name
    order by c.table_name`.execute(trx);
  const sources: Source[] = rows.map((r) => {
    const hidden = SECRET_COLUMNS[r.table_name] ?? [];
    const columns = r.columns.filter((c) => !hidden.includes(c));
    return {
      name: `app.${r.table_name}`,
      columns,
      // ctid order is stable inside one repeatable-read snapshot.
      page: async (t, offset) =>
        (
          await sql<Record<string, unknown>>`select ${sql.join(
            columns.map((c) => sql.ref(c)),
          )} from ${sql.table(`app.${r.table_name}`)} order by ctid limit ${PAGE} offset ${offset}`.execute(
            t,
          )
        ).rows,
    };
  });
  sources.push({
    name: 'identity.user_account',
    columns: ACCOUNT_COLUMNS,
    page: async (t, offset) =>
      (
        await sql<Record<string, unknown>>`
          select ${sql.join(ACCOUNT_COLUMNS.map((c) => sql.ref(`u.${c}`)))}
          from identity.user_account u
          where u.id in (select m.user_id from app.membership m)
          order by u.id limit ${PAGE} offset ${offset}`.execute(t)
      ).rows,
  });
  return sources;
}

/** One person's data in this tenant (a DPDP access request). */
function personSources(userId: string): Source[] {
  const q = (
    name: string,
    columns: string[],
    query: (offset: number) => ReturnType<typeof sql<Record<string, unknown>>>,
  ): Source => ({
    name,
    columns,
    page: async (t, offset) => (await query(offset).execute(t)).rows,
  });
  const mine = sql`(select id from app.membership where user_id = ${userId})`;
  return [
    q(
      'identity.user_account',
      ACCOUNT_COLUMNS,
      (o) =>
        sql`select ${sql.join(ACCOUNT_COLUMNS.map((c) => sql.ref(c)))} from identity.user_account
          where id = ${userId} and id in (select user_id from app.membership) limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.membership',
      ['id', 'status', 'created_at'],
      (o) =>
        sql`select id, status, created_at from app.membership where user_id = ${userId} order by id limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.role_assignment',
      ['role', 'scope_type', 'branch_id', 'department_id', 'group_id', 'subject_id', 'created_at'],
      (o) =>
        sql`select r.name as role, a.scope_type, a.branch_id, a.department_id, a.group_id, a.subject_id, a.created_at
          from app.role_assignment a join app.role r on r.id = a.role_id
          where a.membership_id in ${mine} order by a.id limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.student',
      [
        'id',
        'full_name',
        'admission_no',
        'branch_id',
        'group_id',
        'relationship',
        'date_of_birth',
        'gender',
        'status',
        'roll_no',
        'email',
        'phone',
        'address',
        'blood_group',
        'medical_notes',
        'created_at',
      ],
      (o) =>
        sql`select s.id, s.full_name, s.admission_no, s.branch_id, s.group_id, 'self' as relationship,
            s.date_of_birth, s.gender, s.status, s.roll_no, s.email, s.phone, s.address, s.blood_group, s.medical_notes, s.created_at
          from app.student s where s.membership_id in ${mine}
          union all
          select s.id, s.full_name, s.admission_no, s.branch_id, s.group_id, g.relationship,
            s.date_of_birth, s.gender, s.status, s.roll_no, s.email, s.phone, s.address, s.blood_group, s.medical_notes, s.created_at
          from app.guardian_link g join app.student s on s.id = g.student_id
          where g.guardian_membership_id in ${mine}
          order by 1 limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.guardian',
      ['id', 'full_name', 'phone', 'email', 'occupation', 'address', 'created_at'],
      (o) =>
        sql`select id, full_name, phone, email, occupation, address, created_at from app.guardian
          where membership_id in ${mine} order by id limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.staff',
      [
        'id',
        'full_name',
        'employee_no',
        'designation',
        'email',
        'phone',
        'date_of_birth',
        'gender',
        'joined_on',
        'qualifications',
        'address',
        'status',
        'created_at',
      ],
      (o) =>
        sql`select id, full_name, employee_no, designation, email, phone, date_of_birth, gender, joined_on,
            qualifications, address, status, created_at from app.staff
          where membership_id in ${mine} order by id limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.consent_record',
      ['purpose', 'purpose_version', 'student_id', 'status', 'method', 'given_by_name', 'at'],
      (o) =>
        sql`select p.title as purpose, c.purpose_version, c.student_id, c.status, c.method, c.given_by_name, c.at
          from app.consent_record c join app.consent_purpose p on p.id = c.purpose_id
          where c.given_by_membership_id in ${mine}
             or c.student_id in (select id from app.student where membership_id in ${mine})
          order by c.at limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.result',
      [
        'result_set',
        'student_id',
        'percentage',
        'grade',
        'gpa',
        'cgpa',
        'outcome',
        'rank',
        'subjects',
      ],
      // Published results only, for the person and the children they are guardian of
      // (ADR 0009 §5): drafts and withheld results are not theirs to see yet.
      (o) =>
        sql`select rs.name as result_set, r.student_id, r.percentage, r.grade, r.gpa, r.cgpa, r.outcome, r.rank, r.subjects
          from app.result r join app.result_set rs on rs.id = r.result_set_id and r.revision = rs.published_revision
          where (r.student_id in (select id from app.student where membership_id in ${mine})
              or r.student_id in (select student_id from app.guardian_link where guardian_membership_id in ${mine}))
            and not exists (select 1 from app.result_hold h where h.result_set_id = r.result_set_id and h.student_id = r.student_id)
          order by rs.published_at, r.student_id limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.privacy_request',
      ['number', 'kind', 'status', 'description', 'response', 'created_at', 'completed_at'],
      (o) =>
        sql`select number, kind, status, description, response, created_at, completed_at from app.privacy_request
          where subject_user_id = ${userId} order by number limit ${PAGE} offset ${o}`,
    ),
    q(
      'app.audit_log',
      ['occurred_at', 'action', 'target_type', 'target_id', 'actor_type'],
      (o) =>
        sql`select occurred_at, action, target_type, target_id, actor_type from app.audit_log
          where actor_user_id = ${userId} order by seq limit ${PAGE} offset ${o}`,
    ),
  ];
}

/** JSON Lines and CSV for one source; row counts land in `counts`. */
function tableEntries(trx: Trx, s: Source, counts: Map<string, number>): ZipEntry[] {
  const rows = async function* (format: 'json' | 'csv') {
    if (format === 'csv') yield csvLine(s.columns);
    let n = 0;
    for (let offset = 0; ; offset += PAGE) {
      const page = await s.page(trx, offset);
      for (const r of page)
        yield format === 'json' ? jsonLine(r, s.columns) : csvLine(s.columns.map((c) => r[c]));
      n += page.length;
      if (page.length < PAGE) break;
    }
    counts.set(s.name, n);
  };
  return [
    { path: `json/${s.name}.jsonl`, chunks: rows('json') },
    { path: `csv/${s.name}.csv`, chunks: rows('csv') },
  ];
}

const README = (m: { kind: string; tenantName: string; generatedAt: string }) =>
  [
    `EduSaaS data export`,
    ``,
    `Organisation: ${m.tenantName}`,
    `Kind: ${m.kind === 'tenant_export' ? 'full organisation export' : 'personal data (access request)'}`,
    `Generated: ${m.generatedAt}`,
    ``,
    `json/  One file per table, one JSON object per line (JSON Lines). Exact values:`,
    `       dates are ISO 8601 in UTC, binary values are hex starting with \\x.`,
    `csv/   The same tables for spreadsheets. A cell that starts with = + - or @ is`,
    `       prefixed with an apostrophe so spreadsheet programs do not run it as a formula.`,
    `manifest.json  Tables, row counts and the SHA-256 of every file, to check the export is complete.`,
    ``,
    `Not included: passwords, sign-in codes, authenticator secrets, passkeys and sessions.`,
    ``,
  ].join('\r\n');

/**
 * The archive's entries, read through `trx`, which must be a repeatable-read transaction
 * in the tenant's RLS context, so the export is one consistent snapshot of one tenant.
 */
export async function* exportEntries(
  trx: Trx,
  o: {
    kind: 'tenant_export' | 'person_export';
    tenantId: string;
    subjectUserId?: string;
    now: Date;
  },
  written: WrittenEntry[],
): AsyncGenerator<ZipEntry> {
  const tenant = await trx.selectFrom('app.tenant').select(['name']).executeTakeFirst();
  if (!tenant) throw new Error('Tenant not found in this context');
  const sources =
    o.kind === 'tenant_export' ? await tenantSources(trx) : personSources(o.subjectUserId!);
  const counts = new Map<string, number>();
  for (const s of sources) for (const e of tableEntries(trx, s, counts)) yield e;
  const generatedAt = o.now.toISOString();
  const manifest: ExportManifest = {
    format: 'edusaas-export',
    formatVersion: EXPORT_FORMAT_VERSION,
    kind: o.kind,
    tenantId: o.tenantId,
    ...(o.subjectUserId ? { subjectUserId: o.subjectUserId } : {}),
    generatedAt,
    tables: sources.map((s) => ({
      name: s.name,
      rows: counts.get(s.name) ?? 0,
      files: written.filter(
        (w) => w.path === `json/${s.name}.jsonl` || w.path === `csv/${s.name}.csv`,
      ),
    })),
  };
  yield textEntry('README.txt', README({ kind: o.kind, tenantName: tenant.name, generatedAt }));
  yield textEntry('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
}
