import { describe, expect, it } from 'vitest';
import { computeResults, gradingTemplate } from '@edusaas/domain';
import { DEFAULT_REPORT_CARD, renderReportCard, reportCardOptions } from '../src/results';

const rules = gradingTemplate('cbse')!.rules;
const [result] = computeResults({
  rules,
  assessments: [
    { id: 'pt', weight: 10 },
    { id: 'term', weight: 90 },
  ],
  components: ['maths', 'science', 'english', 'hindi', 'social'].flatMap((s) => [
    {
      id: `${s}-pt`,
      assessmentId: 'pt',
      subjectId: s,
      name: 'Theory',
      maxMarks: 20,
      credits: null,
    },
    {
      id: `${s}-t`,
      assessmentId: 'term',
      subjectId: s,
      name: 'Theory',
      maxMarks: 80,
      credits: null,
    },
  ]),
  students: [{ id: 'st', groupId: 'g' }],
  marks: new Map(
    ['maths', 'science', 'english', 'hindi', 'social'].flatMap((s, i) => [
      [`${s}-pt:st`, { score: 12 + i, status: 'scored' as const }],
      [`${s}-t:st`, { score: 50 + i * 5, status: 'scored' as const }],
    ]),
  ),
  rankScope: 'class',
  percentile: true,
});

const card = () =>
  renderReportCard({
    tenantName: 'Green Valley School',
    setName: 'Term 1',
    yearName: '2026-27',
    options: DEFAULT_REPORT_CARD,
    rules,
    assessments: [
      { id: 'pt', name: 'Periodic test' },
      { id: 'term', name: 'Half-yearly' },
    ],
    subjectNames: new Map([
      ['maths', 'Mathematics'],
      ['science', 'Science'],
      ['english', 'English'],
      ['hindi', 'Hindi (हिन्दी)'],
      ['social', 'Social science'],
    ]),
    student: {
      name: 'Diya Sharma',
      admissionNo: 'A-101',
      rollNo: '7',
      groupName: 'Class 8 Section A',
    },
    result: {
      percentage: String(result!.percentage),
      grade: result!.grade,
      gpa: null,
      cgpa: null,
      outcome: result!.outcome,
      rank: 1,
      percentile: '75.0',
      subjects: result!.subjects,
      attendance: { total: 100, present: 90, late: 2, percent: 92.6 },
    },
    rankOf: 40,
    remark: 'A steady term. Keep reading every day and ask questions in class. '.repeat(4),
    classSign: { name: 'Meera Rao', at: new Date('2026-12-20T00:00:00Z') },
    principalSign: null,
  });

describe('report cards', () => {
  it('renders a PDF, replacing characters the standard fonts cannot draw', async () => {
    const bytes = await card();
    expect(Buffer.from(bytes.slice(0, 5)).toString()).toBe('%PDF-');
    expect(bytes.length).toBeGreaterThan(1000);
  });

  it('is fast enough to make thousands in a background job', async () => {
    const t = Date.now();
    for (let i = 0; i < 50; i++) await card();
    expect((Date.now() - t) / 50).toBeLessThan(100);
  });

  it('keeps only known template options of the right type', () => {
    expect(reportCardOptions({ title: 'Progress report', showRank: 'yes', extra: 1 })).toEqual({
      ...DEFAULT_REPORT_CARD,
      title: 'Progress report',
    });
  });
});
