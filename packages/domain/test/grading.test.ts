import { describe, expect, it } from 'vitest';
import {
  bandFor,
  computeResults,
  GRADING_TEMPLATES,
  gradingTemplate,
  roundTo,
  scoreAttempt,
  seededShuffle,
  validateRules,
  validScore,
  type ComputeComponent,
  type ComputeInput,
  type ComputeMark,
  type GradingRules,
} from '../src';

const rules = (key: string): GradingRules => structuredClone(gradingTemplate(key)!.rules);

const comp = (
  id: string,
  assessmentId: string,
  subjectId: string,
  max: number,
  over: Partial<ComputeComponent> = {},
): ComputeComponent => ({
  id,
  assessmentId,
  subjectId,
  name: 'Theory',
  maxMarks: max,
  credits: null,
  ...over,
});

function input(
  over: Partial<Omit<ComputeInput, 'marks'>> & { marks: Record<string, ComputeMark | number> },
): ComputeInput {
  const marks = new Map<string, ComputeMark>();
  for (const [k, v] of Object.entries(over.marks))
    marks.set(k, typeof v === 'number' ? { score: v, status: 'scored' } : v);
  return {
    rules: rules('cbse'),
    assessments: [{ id: 'a1', weight: 1 }],
    components: [],
    students: [{ id: 's1', groupId: 'g1' }],
    rankScope: 'none',
    percentile: false,
    ...over,
    marks,
  };
}

describe('grading templates', () => {
  it('ships valid rules for every board in the draft', () => {
    expect(GRADING_TEMPLATES.map((t) => t.key)).toEqual([
      'cbse',
      'icse',
      'state_board',
      'us_letter',
      'us_ca_standards',
      'college_cgpa',
    ]);
    for (const t of GRADING_TEMPLATES) expect(validateRules(t.rules), t.key).toEqual([]);
  });

  it('rejects broken rules', () => {
    const r = rules('us_letter');
    r.bands[2]!.min = 99;
    r.bands[0]!.points = null;
    r.bands.push({ min: 0, grade: 'F', points: 0 });
    const problems = validateRules(r);
    expect(problems).toContain('band 3: bands must go from highest to lowest');
    expect(problems).toContain('band 1: GPA schemes need grade points');
    expect(problems.some((p) => p.includes('appears twice'))).toBe(true);
    expect(
      validateRules({ ...rules('cbse'), bands: [{ min: 10, grade: 'A', points: null }] }),
    ).toContain('the last band must start at 0');
    expect(validateRules({ ...rules('us_ca_standards'), aggregate: 'percentage' })[0]).toMatch(
      /standards/,
    );
  });

  it('bands after half-up rounding', () => {
    const cbse = rules('cbse');
    expect(bandFor(cbse, 91).grade).toBe('A1');
    expect(bandFor(cbse, 90.999).grade).toBe('A1');
    expect(bandFor(cbse, 90.99).grade).toBe('A2');
    expect(bandFor(cbse, 32.995).grade).toBe('D');
    expect(bandFor(cbse, 0).grade).toBe('E');
    expect(roundTo(89.995, 2)).toBe(90);
    expect(roundTo(1.005, 2)).toBe(1.01);
  });
});

describe('computeResults', () => {
  it('weights assessments and keeps each component maximum', () => {
    // Periodic test (20 marks, weight 10) and term exam (80 theory + 20 practical, weight 90).
    const r = computeResults(
      input({
        assessments: [
          { id: 'pt', weight: 10 },
          { id: 'term', weight: 90 },
        ],
        components: [
          comp('c1', 'pt', 'maths', 20),
          comp('c2', 'term', 'maths', 80),
          comp('c3', 'term', 'maths', 20, { name: 'Practical' }),
        ],
        marks: { 'c1:s1': 10, 'c2:s1': 72, 'c3:s1': 18 },
      }),
    )[0]!;
    // pt 50%, term 90/100 = 90% → 0.1*50 + 0.9*90 = 86
    expect(r.subjects[0]).toMatchObject({ percent: 86, grade: 'A2', points: 9, passed: true });
    expect(r.subjects[0]!.parts).toEqual([
      { name: 'Theory', percent: 86, grade: 'A2' },
      { name: 'Practical', percent: 90, grade: 'A2' },
    ]);
    expect(r).toMatchObject({ percentage: 86, grade: 'A2', outcome: 'pass' });
  });

  it('counts absent as zero, leaves exempt out, and marks missing marks incomplete', () => {
    const components = [comp('m', 'a1', 'maths', 100), comp('e', 'a1', 'english', 100)];
    const [absent] = computeResults(
      input({ components, marks: { 'm:s1': { score: null, status: 'absent' }, 'e:s1': 80 } }),
    );
    expect(absent!.subjects[0]).toMatchObject({ percent: 0, grade: 'E', passed: false });
    expect(absent!.subjects[0]!.assessments[0]!.absent).toBe(true);
    expect(absent!.outcome).toBe('fail');

    const [exempt] = computeResults(
      input({ components, marks: { 'm:s1': { score: null, status: 'exempt' }, 'e:s1': 80 } }),
    );
    expect(exempt!.subjects[0]!.status).toBe('exempt');
    expect(exempt).toMatchObject({ percentage: 80, outcome: 'pass' });

    const [missing] = computeResults(input({ components, marks: { 'e:s1': 80 } }));
    expect(missing).toMatchObject({ outcome: 'incomplete', percentage: null, grade: null });
  });

  it('computes a credit-weighted GPA on the US scale', () => {
    const r = computeResults(
      input({
        rules: rules('us_letter'),
        components: [
          comp('m', 'a1', 'maths', 100, { credits: 4 }),
          comp('e', 'a1', 'english', 100, { credits: 2 }),
        ],
        marks: { 'm:s1': 94, 'e:s1': 81 },
      }),
    )[0]!;
    // A (4.0) × 4 + B- (2.7) × 2 = 21.4 / 6 = 3.5667
    expect(r.subjects.map((s) => s.grade)).toEqual(['A', 'B-']);
    expect(r.gpa).toBe(3.57);
    expect(r.grade).toBeNull();
    expect(r.outcome).toBe('pass');
  });

  it('computes SGPA and CGPA with earlier credits', () => {
    const r = computeResults(
      input({
        rules: rules('college_cgpa'),
        components: [
          comp('x', 'a1', 'dsa', 100, { credits: 4 }),
          comp('y', 'a1', 'os', 100, { credits: 3 }),
        ],
        marks: { 'x:s1': 85, 'y:s1': 62 },
        prior: new Map([['s1', { credits: 20, weightedPoints: 160 }]]),
      }),
    )[0]!;
    // A+ 9 × 4 + B+ 7 × 3 = 57 / 7 = 8.14; CGPA (57 + 160) / 27 = 8.04
    expect(r.gpa).toBe(8.14);
    expect(r.cgpa).toBe(8.04);
  });

  it('gives standards-based levels per standard with no overall grade', () => {
    const r = computeResults(
      input({
        rules: rules('us_ca_standards'),
        components: [
          comp('n', 'a1', 'maths', 4, { name: 'Number sense' }),
          comp('g', 'a1', 'maths', 4, { name: 'Geometry' }),
        ],
        marks: { 'n:s1': 4, 'g:s1': 2 },
      }),
    )[0]!;
    expect(r.subjects[0]!.parts).toEqual([
      { name: 'Number sense', percent: 100, grade: '4' },
      { name: 'Geometry', percent: 50, grade: '2' },
    ]);
    expect(r.subjects[0]!.grade).toBe('3');
    expect(r).toMatchObject({ percentage: null, grade: null, outcome: 'pass' });
  });

  it('ranks with ties and computes percentiles, per section or class', () => {
    const students = [
      { id: 'a', groupId: 'A' },
      { id: 'b', groupId: 'A' },
      { id: 'c', groupId: 'B' },
      { id: 'd', groupId: 'B' },
      { id: 'e', groupId: 'B' },
    ];
    const marks = { 'm:a': 90, 'm:b': 80, 'm:c': 80, 'm:d': 70 } as Record<string, number>;
    const base = { components: [comp('m', 'a1', 'maths', 100)], students, marks };
    const cls = computeResults(input({ ...base, rankScope: 'class', percentile: true }));
    expect(cls.map((r) => r.rank)).toEqual([1, 2, 2, 4, null]);
    expect(cls.map((r) => r.percentile)).toEqual([87.5, 50, 50, 12.5, null]);
    const sec = computeResults(input({ ...base, rankScope: 'section', percentile: false }));
    expect(sec.map((r) => r.rank)).toEqual([1, 2, 1, 2, null]);
    expect(sec[0]!.percentile).toBeNull();
  });

  it('ignores components of assessments not in the result set', () => {
    const r = computeResults(
      input({
        components: [comp('m', 'a1', 'maths', 100), comp('x', 'other', 'art', 100)],
        marks: { 'm:s1': 50 },
      }),
    )[0]!;
    expect(r.subjects.map((s) => s.subjectId)).toEqual(['maths']);
  });
});

describe('marks and online tests', () => {
  it('accepts scores within the maximum to two decimals', () => {
    expect(validScore(40.5, 50)).toBe(true);
    expect(validScore(50, 50)).toBe(true);
    expect(validScore(50.01, 50)).toBe(false);
    expect(validScore(-1, 50)).toBe(false);
    expect(validScore(1.234, 50)).toBe(false);
  });

  it('scores exact matches, negative marking and blanks', () => {
    const qs = [
      { id: 'q1', marks: 2, correct: ['a'] },
      { id: 'q2', marks: 2, correct: ['b', 'c'] },
      { id: 'q3', marks: 1, correct: ['d'] },
      { id: 'q4', marks: 1, correct: ['a'] },
    ];
    expect(scoreAttempt(qs, { q1: ['a'], q2: ['c', 'b'], q3: ['a'] }, 0.25)).toEqual({
      score: 3.75,
      max: 6,
      correct: 2,
      wrong: 1,
      blank: 1,
    });
    expect(scoreAttempt(qs, { q2: ['b'] }, 0)).toMatchObject({ score: 0, wrong: 1 });
    expect(scoreAttempt(qs, { q1: ['b'], q2: ['a'] }, 1).score).toBe(0);
  });

  it('shuffles the same way for the same seed', () => {
    const items = ['1', '2', '3', '4', '5', '6', '7', '8'];
    const a = seededShuffle(items, 'attempt-1');
    expect(seededShuffle(items, 'attempt-1')).toEqual(a);
    expect([...a].sort()).toEqual(items);
    expect(seededShuffle(items, 'attempt-2')).not.toEqual(a);
  });
});
