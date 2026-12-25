import { type Kysely, sql } from 'kysely';
import { PDFDocument, type PDFFont, type PDFPage, rgb, StandardFonts } from 'pdf-lib';
import { type RegionDatabase, withTenant } from '@edusaas/db';
import {
  computeResults,
  groupDisplayName,
  resolveTerminology,
  type ComputeMark,
  type GradingRules,
  type OrgType,
  type PriorCredits,
  type SubjectResult,
} from '@edusaas/domain';
import type { ObjectStorage } from '@edusaas/storage';
import type { Trx } from './export';

/** Result rows are written in batches of this many (ADR 0009 §4). */
const BATCH = 500;
/** Report cards are recorded in batches, so a retried job resumes where it stopped. */
const CARD_BATCH = 100;

export interface ResultJobParams {
  resultSetId: string;
  /** report_cards: the revision being published, and who asked. */
  revision?: number;
  userId?: string | null;
}

export const reportCardKey = (
  tenantId: string,
  setId: string,
  revision: number,
  studentId: string,
) => `files/${tenantId}/report-cards/${setId}/${revision}/${studentId}.pdf`;

/** Options a report-card template can set (ADR 0009 §6). */
export interface ReportCardOptions {
  title: string;
  showAssessments: boolean;
  showRank: boolean;
  showPercentile: boolean;
  showAttendance: boolean;
  showRemarks: boolean;
  showGradeScale: boolean;
  footer: string;
  classSignatureLabel: string;
  principalSignatureLabel: string;
}

export const DEFAULT_REPORT_CARD: ReportCardOptions = {
  title: 'Report card',
  showAssessments: true,
  showRank: true,
  showPercentile: true,
  showAttendance: true,
  showRemarks: true,
  showGradeScale: true,
  footer: '',
  classSignatureLabel: 'Class Teacher',
  principalSignatureLabel: 'Principal',
};

export function reportCardOptions(raw: unknown): ReportCardOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_REPORT_CARD };
  for (const k of Object.keys(DEFAULT_REPORT_CARD) as (keyof ReportCardOptions)[]) {
    const v = o[k];
    if (typeof v === typeof DEFAULT_REPORT_CARD[k]) (out as Record<string, unknown>)[k] = v;
  }
  return out;
}

const system = <T>(db: Kysely<RegionDatabase>, tenantId: string, fn: (trx: Trx) => Promise<T>) =>
  withTenant(db, { tenantId, actorType: 'system' }, fn);

/** Every group under `rootId`, from one query of the tenant's groups. */
async function groupsUnder(trx: Trx, rootId: string) {
  const groups = await trx
    .selectFrom('app.academic_group')
    .select(['id', 'parent_id', 'kind', 'name'])
    .execute();
  const ids = [rootId];
  for (let i = 0; i < ids.length; i++)
    for (const g of groups) if (g.parent_id === ids[i]) ids.push(g.id);
  return { ids, groups };
}

/** The date range attendance is summarised over: the term, else the academic year. */
async function attendanceRange(
  trx: Trx,
  set: { term_id: string | null; academic_year_id: string },
) {
  if (set.term_id) {
    const t = await trx
      .selectFrom('app.term')
      .select(['starts_on', 'ends_on'])
      .where('id', '=', set.term_id)
      .executeTakeFirst();
    if (t) return t;
  }
  return trx
    .selectFrom('app.academic_year')
    .select(['starts_on', 'ends_on'])
    .where('id', '=', set.academic_year_id)
    .executeTakeFirstOrThrow();
}

/**
 * The `results_compute` job (ADR 0009 §4): loads every mark of the set with a handful of
 * set-based queries, computes in memory, and writes revision n+1 in batches. Runs in one
 * transaction holding the set's row lock, so a mark saved meanwhile waits and then marks
 * the new revision stale.
 */
export async function computeResultSet(
  db: Kysely<RegionDatabase>,
  tenantId: string,
  jobId: string,
  p: ResultJobParams,
) {
  return system(db, tenantId, async (trx) => {
    const set = await trx
      .selectFrom('app.result_set')
      .selectAll()
      .where('id', '=', p.resultSetId)
      .forUpdate()
      .executeTakeFirst();
    if (!set) throw new Error('The result set no longer exists');
    if (set.status !== 'computing' || set.job_id !== jobId)
      return { skipped: true, reason: 'superseded' };

    const version = await trx
      .selectFrom('app.grading_scheme_version')
      .select(['id', 'rules'])
      .where('id', '=', set.scheme_version_id)
      .executeTakeFirstOrThrow();
    const rules = version.rules as unknown as GradingRules;
    const weights = await trx
      .selectFrom('app.result_set_assessment')
      .select(['assessment_id', 'weight'])
      .where('result_set_id', '=', set.id)
      .execute();
    if (weights.length === 0) throw new Error('The result set has no assessments');
    const components = await trx
      .selectFrom('app.assessment_component')
      .select(['id', 'assessment_id', 'subject_id', 'name', 'max_marks', 'credits'])
      .where(
        'assessment_id',
        'in',
        weights.map((w) => w.assessment_id),
      )
      .execute();

    const { ids: groupIds } = await groupsUnder(trx, set.group_id);
    const students = await trx
      .selectFrom('app.student')
      .select(['id', 'group_id'])
      .where('group_id', 'in', groupIds)
      .where('status', '=', 'active')
      .execute();

    const marks = new Map<string, ComputeMark>();
    if (components.length && students.length) {
      const rows = await trx
        .selectFrom('app.mark')
        .select(['component_id', 'student_id', 'score', 'status'])
        .where(
          'component_id',
          'in',
          components.map((c) => c.id),
        )
        .execute();
      for (const m of rows)
        marks.set(`${m.component_id}:${m.student_id}`, {
          score: m.score === null ? null : Number(m.score),
          status: m.status,
        });
    }

    let prior: Map<string, PriorCredits> | undefined;
    if (rules.aggregate === 'credit_gpa' && students.length) {
      prior = new Map();
      const { rows } = await sql<{ student_id: string; subjects: SubjectResult[] }>`
        select r.student_id, r.subjects
          from app.result r
          join app.result_set rs on rs.id = r.result_set_id and r.revision = rs.published_revision
          join app.grading_scheme_version v on v.id = r.scheme_version_id
         where rs.id <> ${set.id} and v.rules ->> 'aggregate' = 'credit_gpa'`.execute(trx);
      for (const r of rows) {
        const acc = prior.get(r.student_id) ?? { credits: 0, weightedPoints: 0 };
        for (const s of r.subjects)
          if (s.status === 'graded' && s.credits && s.points !== null) {
            acc.credits += s.credits;
            acc.weightedPoints += s.credits * s.points;
          }
        prior.set(r.student_id, acc);
      }
    }

    const range = await attendanceRange(trx, set);
    const attendance = new Map<string, Record<string, number>>();
    if (students.length) {
      const { rows } = await sql<{ student_id: string; status: string; n: string }>`
        select r.student_id, r.status, count(*) as n
          from app.attendance_record r
          join app.attendance_session s on s.id = r.session_id
         where s.kind = 'daily' and s.on_date between ${range.starts_on} and ${range.ends_on}
           and s.group_id in (${sql.join(groupIds)})
         group by r.student_id, r.status`.execute(trx);
      for (const r of rows) {
        const a = attendance.get(r.student_id) ?? {};
        a[r.status] = Number(r.n);
        attendance.set(r.student_id, a);
      }
    }

    const results = computeResults({
      rules,
      assessments: weights.map((w) => ({ id: w.assessment_id, weight: Number(w.weight) })),
      components: components.map((c) => ({
        id: c.id,
        assessmentId: c.assessment_id,
        subjectId: c.subject_id,
        name: c.name,
        maxMarks: Number(c.max_marks),
        credits: c.credits === null ? null : Number(c.credits),
      })),
      students: students.map((s) => ({ id: s.id, groupId: s.group_id })),
      marks,
      rankScope: set.rank_scope,
      percentile: set.show_percentile,
      prior,
    });

    const revision = set.revision + 1;
    const now = new Date();
    for (let i = 0; i < results.length; i += BATCH)
      await trx
        .insertInto('app.result')
        .values(
          results.slice(i, i + BATCH).map((r) => ({
            tenant_id: tenantId,
            result_set_id: set.id,
            revision,
            student_id: r.studentId,
            group_id: r.groupId,
            scheme_version_id: version.id,
            percentage: r.percentage,
            grade: r.grade,
            gpa: r.gpa,
            cgpa: r.cgpa,
            outcome: r.outcome,
            rank: r.rank,
            percentile: r.percentile,
            subjects: JSON.stringify(r.subjects),
            attendance: JSON.stringify(attendanceSummary(attendance.get(r.studentId))),
            computed_at: now,
          })),
        )
        .execute();

    await trx
      .updateTable('app.result_set')
      .set({
        revision,
        status: 'computed',
        stale: false,
        job_id: null,
        computed_at: now,
        updated_at: now,
      })
      .where('id', '=', set.id)
      .execute();
    const outcomes = { pass: 0, fail: 0, incomplete: 0 };
    for (const r of results) outcomes[r.outcome]++;
    return { revision, students: results.length, ...outcomes };
  });
}

/** Phase 6 attendance rules (summarise) from per-status counts. */
function attendanceSummary(c: Record<string, number> | undefined) {
  const n = (k: string) => c?.[k] ?? 0;
  const total = ['present', 'absent', 'late', 'half_day', 'excused'].reduce((s, k) => s + n(k), 0);
  const counted = total - n('excused');
  return {
    total,
    present: n('present'),
    absent: n('absent'),
    late: n('late'),
    half_day: n('half_day'),
    excused: n('excused'),
    percent:
      counted > 0
        ? Math.round(((n('present') + n('late') + n('half_day') / 2) / counted) * 1000) / 10
        : null,
  };
}

/**
 * Puts a result set back to where it was when its job gives up for good, so the
 * screen offers "compute" or "publish" again instead of waiting forever.
 */
export async function releaseResultSet(
  db: Kysely<RegionDatabase>,
  tenantId: string,
  jobId: string,
  p: ResultJobParams,
) {
  await system(db, tenantId, (trx) =>
    trx
      .updateTable('app.result_set')
      .set({
        status: sql`case when published_revision is not null and published_revision = revision then 'published'
                         when revision > 0 then 'computed' else 'draft' end`,
        job_id: null,
        updated_at: new Date(),
      })
      .where('id', '=', p.resultSetId)
      .where('job_id', '=', jobId)
      .execute(),
  );
}

// ---------------------------------------------------------------- report cards

interface CardData {
  tenantName: string;
  setName: string;
  yearName: string;
  options: ReportCardOptions;
  rules: GradingRules;
  assessments: { id: string; name: string }[];
  subjectNames: Map<string, string>;
  student: { name: string; admissionNo: string | null; rollNo: string | null; groupName: string };
  result: {
    percentage: string | null;
    grade: string | null;
    gpa: string | null;
    cgpa: string | null;
    outcome: string;
    rank: number | null;
    percentile: string | null;
    subjects: SubjectResult[];
    attendance: Record<string, unknown> | null;
  };
  rankOf: number | null;
  remark: string | null;
  classSign: { name: string; at: Date } | null;
  principalSign: { name: string; at: Date } | null;
}

/** pdf-lib's standard fonts encode WinAnsi only (ADR 0009 §6). */
const pdfText = (s: string) => s.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

const OUTCOME: Record<string, string> = { pass: 'Pass', fail: 'Fail', incomplete: 'Incomplete' };

export async function renderReportCard(d: CardData): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  doc.setTitle(pdfText(`${d.options.title} - ${d.student.name}`));
  doc.setCreator('EduSaaS');
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const W = 595.28;
  const H = 841.89;
  const M = 40;
  let page: PDFPage = doc.addPage([W, H]);
  let y = H - M;
  const ink = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.38, 0.38, 0.42);
  const line = rgb(0.75, 0.75, 0.78);

  const fit = (s: string, f: PDFFont, size: number, width: number) => {
    let t = pdfText(s);
    while (t.length > 1 && f.widthOfTextAtSize(t, size) > width) t = t.slice(0, -2) + '.';
    return t;
  };
  const text = (s: string, x: number, size = 10, f = font, color = ink, width = W - M - x) =>
    page.drawText(fit(s, f, size, width), { x, y, size, font: f, color });
  const need = (h: number) => {
    if (y - h >= M + 20) return;
    page = doc.addPage([W, H]);
    y = H - M;
  };
  const rule = () => {
    page.drawLine({
      start: { x: M, y: y + 4 },
      end: { x: W - M, y: y + 4 },
      thickness: 0.5,
      color: line,
    });
  };

  // Header
  text(d.tenantName, M, 16, bold);
  y -= 20;
  text(`${d.options.title} - ${d.setName}`, M, 12, bold);
  y -= 15;
  text(d.yearName, M, 10, font, muted);
  y -= 24;
  const facts: [string, string][] = [
    ['Student', d.student.name],
    ['Class', d.student.groupName],
    ['Admission no.', d.student.admissionNo ?? '-'],
    ['Roll no.', d.student.rollNo ?? '-'],
  ];
  for (let i = 0; i < facts.length; i += 2) {
    for (let j = 0; j < 2; j++) {
      const f = facts[i + j];
      if (!f) continue;
      const x = M + j * 260;
      text(`${f[0]}:`, x, 10, font, muted, 80);
      text(f[1], x + 82, 10, bold, ink, 170);
    }
    y -= 15;
  }
  y -= 10;

  // Subject table
  const standards = d.rules.basis === 'standards';
  const showPoints = d.result.subjects.some((s) => s.points !== null) && !standards;
  const aCols = d.options.showAssessments && !standards ? d.assessments : [];
  const subjectW = 150;
  const colW = Math.min(
    70,
    (W - 2 * M - subjectW - 60 * (showPoints ? 3 : 2)) / Math.max(1, aCols.length),
  );
  const headers = [
    ...aCols.map((a) => a.name),
    standards ? 'Level' : 'Final %',
    'Grade',
    ...(showPoints ? ['Points'] : []),
  ];
  const widths = [...aCols.map(() => colW), 60, 60, ...(showPoints ? [60] : [])];
  if (standards) {
    widths.splice(0, 1);
    headers.splice(0, 1);
  }
  const row = (cells: string[], first: string, f = font) => {
    need(16);
    text(first, M, 9.5, f, ink, subjectW - 6);
    let x = M + subjectW;
    cells.forEach((c, i) => {
      text(c, x, 9.5, f, ink, widths[i]! - 4);
      x += widths[i]!;
    });
    y -= 14;
  };
  row(headers, standards ? 'Subject / standard' : 'Subject', bold);
  rule();
  y -= 2;
  for (const s of d.result.subjects) {
    const name = d.subjectNames.get(s.subjectId) ?? 'Subject';
    if (standards) {
      row([s.grade ?? '-'], name, bold);
      for (const p of s.parts) row([p.grade ?? '-'], `   ${p.name}`);
      continue;
    }
    const per = aCols.map((a) => {
      const part = s.assessments.find((x) => x.assessmentId === a.id);
      if (!part) return '-';
      if (part.absent) return 'AB';
      return part.percent === null ? '-' : part.percent.toFixed(1);
    });
    const exempt = s.status === 'exempt';
    row(
      [
        ...per,
        exempt ? 'Exempt' : s.percent === null ? '-' : s.percent.toFixed(2),
        s.grade ?? '-',
        ...(showPoints ? [s.points === null ? '-' : String(s.points)] : []),
      ],
      name,
    );
  }
  y -= 6;
  rule();
  y -= 12;

  // Overall
  const overall: [string, string][] = [];
  if (d.result.percentage !== null)
    overall.push(['Percentage', `${Number(d.result.percentage).toFixed(2)}%`]);
  if (d.result.grade) overall.push(['Grade', d.result.grade]);
  if (d.result.gpa !== null)
    overall.push([
      d.rules.aggregate === 'credit_gpa' ? 'SGPA' : 'GPA',
      Number(d.result.gpa).toFixed(2),
    ]);
  if (d.result.cgpa !== null) overall.push(['CGPA', Number(d.result.cgpa).toFixed(2)]);
  overall.push(['Result', OUTCOME[d.result.outcome] ?? d.result.outcome]);
  if (d.options.showRank && d.rankOf !== null && d.result.rank !== null)
    overall.push(['Rank', `${d.result.rank} of ${d.rankOf}`]);
  if (d.options.showPercentile && d.result.percentile !== null)
    overall.push(['Percentile', Number(d.result.percentile).toFixed(1)]);
  const att = d.result.attendance as {
    total?: number;
    present?: number;
    late?: number;
    percent?: number | null;
  } | null;
  if (d.options.showAttendance && att && att.total)
    overall.push([
      'Attendance',
      `${(att.present ?? 0) + (att.late ?? 0)} of ${att.total} days${att.percent === null || att.percent === undefined ? '' : ` (${att.percent}%)`}`,
    ]);
  for (let i = 0; i < overall.length; i += 3) {
    need(16);
    for (let j = 0; j < 3; j++) {
      const o = overall[i + j];
      if (!o) continue;
      const x = M + j * 172;
      text(`${o[0]}:`, x, 10, font, muted, 70);
      text(o[1], x + 70, 10, bold, ink, 100);
    }
    y -= 16;
  }

  if (d.options.showRemarks && d.remark) {
    y -= 8;
    need(40);
    text('Remarks', M, 10, bold);
    y -= 14;
    // Wrap the remark at word boundaries.
    const words = pdfText(d.remark).split(/\s+/);
    let lineText = '';
    for (const w of words) {
      const next = lineText ? `${lineText} ${w}` : w;
      if (font.widthOfTextAtSize(next, 10) > W - 2 * M && lineText) {
        need(14);
        text(lineText, M);
        y -= 13;
        lineText = w;
      } else lineText = next;
    }
    if (lineText) {
      need(14);
      text(lineText, M);
      y -= 13;
    }
  }

  // Sign-offs
  y -= 20;
  need(50);
  const sign = (label: string, s: { name: string; at: Date } | null, x: number) => {
    const yy = y;
    text(s ? s.name : ' ', x, 10, bold, ink, 220);
    y -= 13;
    text(s ? `Signed ${s.at.toISOString().slice(0, 10)}` : 'Not signed', x, 8.5, font, muted, 220);
    y -= 12;
    text(label, x, 9, font, ink, 220);
    y = yy;
  };
  sign(d.options.classSignatureLabel, d.classSign, M);
  sign(d.options.principalSignatureLabel, d.principalSign, M + 280);
  y -= 44;

  if (d.options.showGradeScale) {
    need(30);
    text('Grading scale', M, 9, bold, muted);
    y -= 12;
    const parts = d.rules.bands.map((b, i) => {
      const top = i === 0 ? 100 : d.rules.bands[i - 1]!.min;
      return `${b.grade}: ${b.min}${i === 0 ? '+' : `-<${top}`}${b.points !== null ? ` (${b.points})` : ''}`;
    });
    let lineText = '';
    for (const part of parts) {
      const next = lineText ? `${lineText}   ${part}` : part;
      if (font.widthOfTextAtSize(next, 8) > W - 2 * M && lineText) {
        need(12);
        text(lineText, M, 8, font, muted);
        y -= 11;
        lineText = part;
      } else lineText = next;
    }
    if (lineText) {
      need(12);
      text(lineText, M, 8, font, muted);
      y -= 11;
    }
  }
  if (d.options.footer) {
    need(14);
    y -= 6;
    text(d.options.footer, M, 8, font, muted);
  }
  return doc.save();
}

/**
 * The `report_cards` job (ADR 0009 §5): one PDF per student for the revision, then the
 * revision is published. Cards already written for the revision are skipped, so a retry
 * resumes. Withheld students get a card too; it is served once the hold is released.
 */
export async function generateReportCards(
  db: Kysely<RegionDatabase>,
  storage: ObjectStorage,
  tenantId: string,
  jobId: string,
  p: ResultJobParams,
  heartbeat?: () => void,
) {
  const revision = p.revision;
  if (!revision) throw new Error('report_cards needs params.revision');
  const ctx = await system(db, tenantId, async (trx) => {
    const set = await trx
      .selectFrom('app.result_set')
      .selectAll()
      .where('id', '=', p.resultSetId)
      .executeTakeFirst();
    if (!set) throw new Error('The result set no longer exists');
    if (set.status !== 'publishing' || set.job_id !== jobId || set.revision !== revision)
      return null;
    const tenant = await trx
      .selectFrom('app.tenant')
      .select(['name', 'org_type', 'terminology'])
      .executeTakeFirstOrThrow();
    const year = await trx
      .selectFrom('app.academic_year')
      .select('name')
      .where('id', '=', set.academic_year_id)
      .executeTakeFirstOrThrow();
    const version = await trx
      .selectFrom('app.grading_scheme_version')
      .select('rules')
      .where('id', '=', set.scheme_version_id)
      .executeTakeFirstOrThrow();
    const template = set.template_id
      ? await trx
          .selectFrom('app.report_card_template')
          .select('options')
          .where('id', '=', set.template_id)
          .executeTakeFirst()
      : undefined;
    const assessments = await trx
      .selectFrom('app.result_set_assessment as w')
      .innerJoin('app.assessment as a', 'a.id', 'w.assessment_id')
      .select(['a.id', 'a.name'])
      .where('w.result_set_id', '=', set.id)
      .orderBy('a.starts_on')
      .orderBy('a.name')
      .execute();
    const subjects = await trx.selectFrom('app.subject').select(['id', 'name']).execute();
    const { groups } = await groupsUnder(trx, set.group_id);
    const signoffs = await trx
      .selectFrom('app.result_signoff')
      .select(['kind', 'group_id', 'signer_name', 'signed_at'])
      .where('result_set_id', '=', set.id)
      .where('revision', '=', revision)
      .execute();
    const remarks = await trx
      .selectFrom('app.result_remark')
      .select(['student_id', 'remark'])
      .where('result_set_id', '=', set.id)
      .execute();
    const done = await trx
      .selectFrom('app.report_card')
      .select('student_id')
      .where('result_set_id', '=', set.id)
      .where('revision', '=', revision)
      .execute();
    return {
      set,
      tenant,
      yearName: year.name,
      rules: version.rules as unknown as GradingRules,
      options: reportCardOptions(template?.options),
      assessments,
      subjectNames: new Map(subjects.map((s) => [s.id, s.name])),
      groups,
      signoffs,
      remarks: new Map(remarks.map((r) => [r.student_id, r.remark])),
      done: new Set(done.map((d) => d.student_id)),
    };
  });
  if (!ctx) return { skipped: true, reason: 'superseded' };

  const terms = resolveTerminology(ctx.tenant.org_type as OrgType, ctx.tenant.terminology);
  const byId = new Map(ctx.groups.map((g) => [g.id, g]));
  const groupName = (id: string) => {
    const chain = [];
    for (
      let g = byId.get(id);
      g && chain.length < 20;
      g = g.parent_id ? byId.get(g.parent_id) : undefined
    )
      chain.unshift(g);
    return groupDisplayName(chain as never, terms);
  };
  const principal = ctx.signoffs.find((s) => s.kind === 'principal') ?? null;
  const classSign = new Map(
    ctx.signoffs.filter((s) => s.kind === 'class').map((s) => [s.group_id!, s] as const),
  );

  // Pool sizes for "rank n of m".
  const rankPool = new Map<string, number>();
  if (ctx.set.rank_scope !== 'none') {
    const { rows: pools } = await system(db, tenantId, (trx) =>
      sql<{ pool: string; n: string }>`
        select ${ctx.set.rank_scope === 'section' ? sql`group_id::text` : sql`'all'`} as pool, count(*) as n
          from app.result where result_set_id = ${ctx.set.id} and revision = ${revision} and rank is not null
         group by 1`.execute(trx),
    );
    for (const r of pools) rankPool.set(r.pool, Number(r.n));
  }

  let generated = 0;
  let offset = 0;
  for (;;) {
    const rows = await system(db, tenantId, (trx) =>
      trx
        .selectFrom('app.result as r')
        .innerJoin('app.student as s', 's.id', 'r.student_id')
        .select([
          'r.student_id',
          'r.group_id',
          'r.percentage',
          'r.grade',
          'r.gpa',
          'r.cgpa',
          'r.outcome',
          'r.rank',
          'r.percentile',
          'r.subjects',
          'r.attendance',
          's.full_name',
          's.admission_no',
          's.roll_no',
        ])
        .where('r.result_set_id', '=', ctx.set.id)
        .where('r.revision', '=', revision)
        .orderBy('r.student_id')
        .limit(CARD_BATCH)
        .offset(offset)
        .execute(),
    );
    if (rows.length === 0) break;
    offset += rows.length;
    const written: { student_id: string; key: string; size: number }[] = [];
    for (const r of rows) {
      if (ctx.done.has(r.student_id)) continue;
      const pool = rankPool.get(ctx.set.rank_scope === 'section' ? r.group_id : 'all') ?? null;
      const cs = classSign.get(r.group_id) ?? null;
      const bytes = await renderReportCard({
        tenantName: ctx.tenant.name,
        setName: ctx.set.name,
        yearName: ctx.yearName,
        options: ctx.options,
        rules: ctx.rules,
        assessments: ctx.assessments,
        subjectNames: ctx.subjectNames,
        student: {
          name: r.full_name,
          admissionNo: r.admission_no,
          rollNo: r.roll_no,
          groupName: groupName(r.group_id),
        },
        result: {
          percentage: r.percentage,
          grade: r.grade,
          gpa: r.gpa,
          cgpa: r.cgpa,
          outcome: r.outcome,
          rank: r.rank,
          percentile: r.percentile,
          subjects: r.subjects as unknown as SubjectResult[],
          attendance: r.attendance,
        },
        rankOf: pool,
        remark: ctx.remarks.get(r.student_id) ?? null,
        classSign: cs ? { name: cs.signer_name, at: cs.signed_at } : null,
        principalSign: principal ? { name: principal.signer_name, at: principal.signed_at } : null,
      });
      const key = reportCardKey(tenantId, ctx.set.id, revision, r.student_id);
      await storage.put(key, Buffer.from(bytes), { contentType: 'application/pdf' });
      written.push({ student_id: r.student_id, key, size: bytes.length });
    }
    if (written.length)
      await system(db, tenantId, (trx) =>
        trx
          .insertInto('app.report_card')
          .values(
            written.map((w) => ({
              tenant_id: tenantId,
              result_set_id: ctx.set.id,
              revision,
              student_id: w.student_id,
              file_key: w.key,
              size_bytes: w.size,
              generated_at: new Date(),
            })),
          )
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'result_set_id', 'revision', 'student_id']).doNothing(),
          )
          .execute(),
      );
    generated += written.length;
    heartbeat?.();
  }

  const published = await system(db, tenantId, async (trx) => {
    const res = await trx
      .updateTable('app.result_set')
      .set({
        status: 'published',
        published_revision: revision,
        published_at: new Date(),
        published_by_user_id: p.userId ?? null,
        job_id: null,
        updated_at: new Date(),
      })
      .where('id', '=', ctx.set.id)
      .where('job_id', '=', jobId)
      .where('status', '=', 'publishing')
      .executeTakeFirst();
    return Number(res.numUpdatedRows) === 1;
  });
  return { revision, generated, cards: offset, published };
}
