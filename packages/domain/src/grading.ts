/**
 * Grading and result computation (ADR 0009 §3–4). Pure functions: the results job loads
 * marks, calls `computeResults`, and stores what it returns as a snapshot. Nothing here
 * reads a database, so the same rules run in tests, the API and the worker.
 */

export const ASSESSMENT_KINDS = [
  'exam',
  'unit_test',
  'class_test',
  'assignment',
  'project',
  'practical',
  'online_test',
] as const;
export type AssessmentKind = (typeof ASSESSMENT_KINDS)[number];

export const MARK_STATUSES = ['scored', 'absent', 'exempt'] as const;
export type MarkStatus = (typeof MARK_STATUSES)[number];

export const SHEET_STATUSES = ['draft', 'submitted', 'moderated', 'approved'] as const;
export type SheetStatus = (typeof SHEET_STATUSES)[number];

export const GRADING_BASES = ['percentage', 'standards'] as const;
export const GRADING_AGGREGATES = ['percentage', 'gpa', 'credit_gpa', 'none'] as const;
export type GradingAggregate = (typeof GRADING_AGGREGATES)[number];

export interface GradeBand {
  /** Lowest percentage (0–100) that earns this band. */
  min: number;
  grade: string;
  points: number | null;
  label?: string;
}

export interface GradingRules {
  basis: (typeof GRADING_BASES)[number];
  /** Highest first; the last band starts at 0. */
  bands: GradeBand[];
  /** A subject below this fails; null means no pass/fail. */
  passPercent: number | null;
  aggregate: GradingAggregate;
  /** Percentages are rounded half-up to this many decimals before banding. */
  decimals: number;
  gpaScale?: number;
}

export interface GradingTemplate {
  key: string;
  name: string;
  board: string;
  country: 'IN' | 'US' | null;
  description: string;
  rules: GradingRules;
}

const band = (min: number, grade: string, points: number | null, label?: string): GradeBand =>
  label ? { min, grade, points, label } : { min, grade, points };

/**
 * Built-in starting points (ADR 0009 §3). A scheme copies one of these into its first
 * version; schools check the values against their board's current circular.
 */
export const GRADING_TEMPLATES: readonly GradingTemplate[] = [
  {
    key: 'cbse',
    name: 'CBSE (8-point scale)',
    board: 'CBSE',
    country: 'IN',
    description: 'A1 to E with grade points 10 to 4; pass at 33 per cent in each subject.',
    rules: {
      basis: 'percentage',
      bands: [
        band(91, 'A1', 10),
        band(81, 'A2', 9),
        band(71, 'B1', 8),
        band(61, 'B2', 7),
        band(51, 'C1', 6),
        band(41, 'C2', 5),
        band(33, 'D', 4),
        band(0, 'E', 0, 'Needs improvement'),
      ],
      passPercent: 33,
      aggregate: 'percentage',
      decimals: 2,
    },
  },
  {
    key: 'icse',
    name: 'ICSE',
    board: 'CISCE',
    country: 'IN',
    description: 'Percentage with letter grades; pass at 33 per cent in each subject.',
    rules: {
      basis: 'percentage',
      bands: [
        band(90, 'A+', null),
        band(80, 'A', null),
        band(70, 'B+', null),
        band(60, 'B', null),
        band(50, 'C+', null),
        band(40, 'C', null),
        band(33, 'D', null),
        band(0, 'E', null, 'Fail'),
      ],
      passPercent: 33,
      aggregate: 'percentage',
      decimals: 2,
    },
  },
  {
    key: 'state_board',
    name: 'Indian state board (divisions)',
    board: 'State board',
    country: 'IN',
    description: 'Distinction, First, Second and Pass class; pass at 35 per cent in each subject.',
    rules: {
      basis: 'percentage',
      bands: [
        band(75, 'Distinction', null),
        band(60, 'First Class', null),
        band(50, 'Second Class', null),
        band(35, 'Pass Class', null),
        band(0, 'Fail', null),
      ],
      passPercent: 35,
      aggregate: 'percentage',
      decimals: 2,
    },
  },
  {
    key: 'us_letter',
    name: 'US letter grades (4.0 GPA)',
    board: 'US',
    country: 'US',
    description: 'A+ to F with plus and minus on the 4.0 scale; D- (60) is the lowest pass.',
    rules: {
      basis: 'percentage',
      bands: [
        band(97, 'A+', 4),
        band(93, 'A', 4),
        band(90, 'A-', 3.7),
        band(87, 'B+', 3.3),
        band(83, 'B', 3),
        band(80, 'B-', 2.7),
        band(77, 'C+', 2.3),
        band(73, 'C', 2),
        band(70, 'C-', 1.7),
        band(67, 'D+', 1.3),
        band(63, 'D', 1),
        band(60, 'D-', 0.7),
        band(0, 'F', 0),
      ],
      passPercent: 60,
      aggregate: 'gpa',
      decimals: 2,
      gpaScale: 4,
    },
  },
  {
    key: 'us_ca_standards',
    name: 'California standards-based (1–4)',
    board: 'California',
    country: 'US',
    description:
      'Each standard is scored 1–4: 4 exceeds, 3 meets, 2 nearly meets, 1 not yet meeting.',
    rules: {
      basis: 'standards',
      bands: [
        band(87.5, '4', 4, 'Exceeds standard'),
        band(62.5, '3', 3, 'Meets standard'),
        band(37.5, '2', 2, 'Nearly meets standard'),
        band(0, '1', 1, 'Not yet meeting standard'),
      ],
      passPercent: null,
      aggregate: 'none',
      decimals: 1,
    },
  },
  {
    key: 'college_cgpa',
    name: 'College CGPA (10-point, credits)',
    board: 'UGC CBCS',
    country: 'IN',
    description: 'O to F with grade points 10 to 0, credit-weighted SGPA and CGPA; pass at 40.',
    rules: {
      basis: 'percentage',
      bands: [
        band(90, 'O', 10, 'Outstanding'),
        band(80, 'A+', 9, 'Excellent'),
        band(70, 'A', 8, 'Very good'),
        band(60, 'B+', 7, 'Good'),
        band(55, 'B', 6, 'Above average'),
        band(50, 'C', 5, 'Average'),
        band(40, 'P', 4, 'Pass'),
        band(0, 'F', 0, 'Fail'),
      ],
      passPercent: 40,
      aggregate: 'credit_gpa',
      decimals: 2,
      gpaScale: 10,
    },
  },
];

export const gradingTemplate = (key: string) => GRADING_TEMPLATES.find((t) => t.key === key);

/** Problems with a set of rules; empty when they are usable. */
export function validateRules(r: GradingRules): string[] {
  const out: string[] = [];
  if (!(GRADING_BASES as readonly string[]).includes(r.basis)) out.push('basis is not valid');
  if (!(GRADING_AGGREGATES as readonly string[]).includes(r.aggregate))
    out.push('aggregate is not valid');
  if (r.basis === 'standards' && r.aggregate !== 'none')
    out.push('standards-based grading has no overall aggregate (use "none")');
  if (!Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 2)
    out.push('decimals must be 0, 1 or 2');
  if (r.passPercent !== null && !(r.passPercent >= 0 && r.passPercent <= 100))
    out.push('passPercent must be between 0 and 100');
  if (!Array.isArray(r.bands) || r.bands.length === 0 || r.bands.length > 20)
    out.push('there must be 1 to 20 bands');
  else {
    const grades = new Set<string>();
    r.bands.forEach((b, i) => {
      if (!(b.min >= 0 && b.min <= 100)) out.push(`band ${i + 1}: min must be 0 to 100`);
      if (!b.grade?.trim() || b.grade.length > 20)
        out.push(`band ${i + 1}: grade must be 1 to 20 characters`);
      if (grades.has(b.grade)) out.push(`band ${i + 1}: grade ${b.grade} appears twice`);
      grades.add(b.grade);
      if (i > 0 && !(b.min < r.bands[i - 1]!.min))
        out.push(`band ${i + 1}: bands must go from highest to lowest`);
      const gpa = r.aggregate === 'gpa' || r.aggregate === 'credit_gpa';
      if (gpa && (b.points === null || b.points === undefined || !(b.points >= 0)))
        out.push(`band ${i + 1}: GPA schemes need grade points`);
      if (b.points !== null && b.points !== undefined && !(b.points >= 0 && b.points <= 100))
        out.push(`band ${i + 1}: points must be 0 to 100`);
    });
    if (r.bands[r.bands.length - 1]!.min !== 0) out.push('the last band must start at 0');
  }
  return out;
}

/** Half-up rounding that is not fooled by binary fractions (89.995 → 90.00). */
export function roundTo(n: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round((n + Number.EPSILON * Math.max(1, Math.abs(n))) * f) / f;
}

export function bandFor(rules: GradingRules, percent: number): GradeBand {
  const p = roundTo(percent, rules.decimals);
  return rules.bands.find((b) => p >= b.min) ?? rules.bands[rules.bands.length - 1]!;
}

// ---------------------------------------------------------------- computation

export interface ComputeComponent {
  id: string;
  assessmentId: string;
  subjectId: string;
  /** "Theory", "Practical", or a standard's name. */
  name: string;
  maxMarks: number;
  credits: number | null;
}

export interface ComputeMark {
  score: number | null;
  status: MarkStatus;
}

export interface ComputeStudent {
  id: string;
  /** The group the student is enrolled in (usually a section). */
  groupId: string;
}

export interface PriorCredits {
  credits: number;
  weightedPoints: number;
}

export interface ComputeInput {
  rules: GradingRules;
  assessments: readonly { id: string; weight: number }[];
  components: readonly ComputeComponent[];
  students: readonly ComputeStudent[];
  /** Keyed by `${componentId}:${studentId}`. */
  marks: ReadonlyMap<string, ComputeMark>;
  rankScope: 'none' | 'section' | 'class';
  percentile: boolean;
  /** Earlier published credit-GPA results, for CGPA. */
  prior?: ReadonlyMap<string, PriorCredits>;
}

export interface AssessmentPart {
  assessmentId: string;
  score: number;
  max: number;
  percent: number | null;
  absent: boolean;
}

export interface SubjectResult {
  subjectId: string;
  status: 'graded' | 'exempt' | 'missing';
  percent: number | null;
  grade: string | null;
  points: number | null;
  credits: number | null;
  passed: boolean | null;
  assessments: AssessmentPart[];
  /** Per component name (theory/practical, or each standard), weighted across assessments. */
  parts: { name: string; percent: number | null; grade: string | null }[];
}

export type Outcome = 'pass' | 'fail' | 'incomplete';

export interface StudentResult {
  studentId: string;
  groupId: string;
  subjects: SubjectResult[];
  percentage: number | null;
  grade: string | null;
  /** GPA (gpa) or SGPA (credit_gpa). */
  gpa: number | null;
  cgpa: number | null;
  outcome: Outcome;
  rank: number | null;
  percentile: number | null;
}

interface Acc {
  score: number;
  max: number;
  missing: boolean;
  absentAll: boolean;
  counted: boolean;
}

/** Weighted mean of percentages; entries with null percent are left out. */
function weighted(parts: { weight: number; percent: number | null }[]): number | null {
  let w = 0;
  let sum = 0;
  for (const p of parts)
    if (p.percent !== null && p.weight > 0) {
      w += p.weight;
      sum += p.weight * p.percent;
    }
  return w > 0 ? sum / w : null;
}

function accumulate(
  comps: readonly ComputeComponent[],
  studentId: string,
  marks: ReadonlyMap<string, ComputeMark>,
): Acc {
  const a: Acc = { score: 0, max: 0, missing: false, absentAll: true, counted: false };
  for (const c of comps) {
    const m = marks.get(`${c.id}:${studentId}`);
    if (m?.status === 'exempt') continue;
    a.counted = true;
    a.max += c.maxMarks;
    if (!m || (m.status === 'scored' && m.score === null)) {
      a.missing = true;
      continue;
    }
    if (m.status === 'scored') {
      a.score += m.score ?? 0;
      a.absentAll = false;
    }
  }
  return a;
}

/**
 * Results for every student (ADR 0009 §4). Subject percentage = weighted mean of the
 * student's percentage in each assessment that has the subject (assessments where the
 * student is exempt from all of it are left out). Overall depends on `rules.aggregate`.
 */
export function computeResults(input: ComputeInput): StudentResult[] {
  const { rules } = input;
  const weightOf = new Map(input.assessments.map((a) => [a.id, a.weight]));
  const order = new Map(input.assessments.map((a, i) => [a.id, i]));
  const comps = input.components.filter((c) => weightOf.has(c.assessmentId));
  const subjects = [...new Set(comps.map((c) => c.subjectId))];
  const bySubject = new Map<string, ComputeComponent[]>();
  for (const c of comps) bySubject.set(c.subjectId, [...(bySubject.get(c.subjectId) ?? []), c]);

  const results: StudentResult[] = input.students.map((st) => {
    const subjectResults: SubjectResult[] = subjects.map((subjectId) => {
      const sc = bySubject.get(subjectId)!;
      const credits = sc.reduce<number | null>(
        (m, c) => (c.credits === null ? m : Math.max(m ?? 0, c.credits)),
        null,
      );
      const assessmentIds = [...new Set(sc.map((c) => c.assessmentId))].sort(
        (a, b) => order.get(a)! - order.get(b)!,
      );
      let missing = false;
      const parts: AssessmentPart[] = [];
      for (const aid of assessmentIds) {
        const acc = accumulate(
          sc.filter((c) => c.assessmentId === aid),
          st.id,
          input.marks,
        );
        if (!acc.counted) continue;
        if (acc.missing) missing = true;
        parts.push({
          assessmentId: aid,
          score: acc.score,
          max: acc.max,
          percent: acc.missing || acc.max === 0 ? null : (acc.score / acc.max) * 100,
          absent: !acc.missing && acc.absentAll,
        });
      }
      const names = [...new Set(sc.map((c) => c.name))];
      const named = names.map((name) => {
        const per = assessmentIds
          .map((aid) => {
            const acc = accumulate(
              sc.filter((c) => c.assessmentId === aid && c.name === name),
              st.id,
              input.marks,
            );
            if (!acc.counted) return null;
            return {
              weight: weightOf.get(aid)!,
              percent: acc.missing || acc.max === 0 ? null : (acc.score / acc.max) * 100,
            };
          })
          .filter((x): x is { weight: number; percent: number | null } => x !== null);
        const p = per.some((x) => x.percent === null) ? null : weighted(per);
        return {
          name,
          percent: p === null ? null : roundTo(p, rules.decimals),
          grade: p === null ? null : bandFor(rules, p).grade,
        };
      });
      if (parts.length === 0)
        return {
          subjectId,
          status: 'exempt',
          percent: null,
          grade: null,
          points: null,
          credits,
          passed: null,
          assessments: [],
          parts: [],
        };
      const raw = missing
        ? null
        : weighted(
            parts.map((p) => ({ weight: weightOf.get(p.assessmentId)!, percent: p.percent })),
          );
      const b = raw === null ? null : bandFor(rules, raw);
      const percent = raw === null ? null : roundTo(raw, rules.decimals);
      return {
        subjectId,
        status: missing ? 'missing' : 'graded',
        percent,
        grade: b?.grade ?? null,
        points: b?.points ?? null,
        credits,
        passed:
          percent === null || rules.passPercent === null ? null : percent >= rules.passPercent,
        assessments: parts.map((p) => ({
          ...p,
          percent: p.percent === null ? null : roundTo(p.percent, rules.decimals),
        })),
        parts: named,
      };
    });

    const graded = subjectResults.filter((s) => s.status === 'graded');
    const incomplete = subjectResults.some((s) => s.status === 'missing') || graded.length === 0;
    let percentage: number | null = null;
    let grade: string | null = null;
    let gpa: number | null = null;
    let cgpa: number | null = null;
    if (!incomplete) {
      percentage = roundTo(
        graded.reduce((s, x) => s + x.percent!, 0) / graded.length,
        rules.decimals,
      );
      if (rules.aggregate === 'percentage') grade = bandFor(rules, percentage).grade;
      if (rules.aggregate === 'gpa') {
        const withCredits = graded.every((s) => s.credits !== null && s.credits > 0);
        const w = withCredits ? graded.reduce((s, x) => s + x.credits!, 0) : graded.length;
        const sum = graded.reduce(
          (s, x) => s + (x.points ?? 0) * (withCredits ? x.credits! : 1),
          0,
        );
        gpa = roundTo(sum / w, 2);
      }
      if (rules.aggregate === 'credit_gpa') {
        const counted = graded.filter((s) => s.credits !== null && s.credits > 0);
        const credits = counted.reduce((s, x) => s + x.credits!, 0);
        const wp = counted.reduce((s, x) => s + x.credits! * (x.points ?? 0), 0);
        if (credits > 0) gpa = roundTo(wp / credits, 2);
        const prior = input.prior?.get(st.id);
        const allCredits = credits + (prior?.credits ?? 0);
        if (allCredits > 0) cgpa = roundTo((wp + (prior?.weightedPoints ?? 0)) / allCredits, 2);
      }
      if (rules.aggregate === 'none') percentage = null;
    }
    const outcome: Outcome = incomplete
      ? 'incomplete'
      : graded.some((s) => s.passed === false)
        ? 'fail'
        : 'pass';
    return {
      studentId: st.id,
      groupId: st.groupId,
      subjects: subjectResults,
      percentage,
      grade,
      gpa,
      cgpa,
      outcome,
      rank: null,
      percentile: null,
    };
  });

  rankAndPercentile(results, input);
  return results;
}

function rankAndPercentile(results: StudentResult[], input: ComputeInput) {
  const key = (r: StudentResult) =>
    input.rules.aggregate === 'gpa' || input.rules.aggregate === 'credit_gpa'
      ? r.gpa
      : r.percentage;
  if (input.rankScope === 'none' && !input.percentile) return;
  const pools = new Map<string, StudentResult[]>();
  for (const r of results) {
    if (r.outcome === 'incomplete' || key(r) === null) continue;
    const pool = input.rankScope === 'section' ? r.groupId : 'all';
    pools.set(pool, [...(pools.get(pool) ?? []), r]);
  }
  for (const pool of pools.values()) {
    const values = pool.map((r) => key(r)!).sort((a, b) => b - a);
    const n = values.length;
    for (const r of pool) {
      const v = key(r)!;
      const above = values.filter((x) => x > v).length;
      const equal = values.filter((x) => x === v).length;
      if (input.rankScope !== 'none') r.rank = above + 1;
      if (input.percentile)
        r.percentile = roundTo(((n - above - equal + 0.5 * equal) / n) * 100, 1);
    }
  }
}

/** Is `score` usable for a component with this maximum? Two decimals at most. */
export function validScore(score: number, max: number): boolean {
  return (
    Number.isFinite(score) &&
    score >= 0 &&
    score <= max &&
    Math.abs(score * 100 - Math.round(score * 100)) < 1e-6
  );
}

// ---------------------------------------------------------------- online tests

export interface McqQuestion {
  id: string;
  marks: number;
  correct: readonly string[];
}

/** Score for one attempt (ADR 0009 §7): exact match earns the marks; a wrong answer loses `negative` × marks. */
export function scoreAttempt(
  questions: readonly McqQuestion[],
  answers: Readonly<Record<string, readonly string[]>>,
  negative: number,
): { score: number; max: number; correct: number; wrong: number; blank: number } {
  let score = 0;
  let max = 0;
  let correct = 0;
  let wrong = 0;
  let blank = 0;
  for (const q of questions) {
    max += q.marks;
    const a = answers[q.id] ?? [];
    if (a.length === 0) {
      blank++;
      continue;
    }
    const chosen = new Set(a);
    const right = chosen.size === q.correct.length && q.correct.every((c) => chosen.has(c));
    if (right) {
      correct++;
      score += q.marks;
    } else {
      wrong++;
      score -= negative * q.marks;
    }
  }
  return { score: Math.max(0, roundTo(score, 2)), max: roundTo(max, 2), correct, wrong, blank };
}

/** A stable per-attempt shuffle (Fisher–Yates driven by a seed string). */
export function seededShuffle<T>(items: readonly T[], seed: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const next = () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}
