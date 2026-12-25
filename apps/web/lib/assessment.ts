'use client';

import { t } from '@edusaas/i18n';

/** Shapes the Phase 7 API returns (ADR 0009). */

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

export type SheetStatus = 'draft' | 'submitted' | 'moderated' | 'approved';
export type MarkStatus = 'scored' | 'absent' | 'exempt';

export interface GradeBand {
  min: number;
  grade: string;
  points: number | null;
  label?: string;
}

export interface GradingRules {
  basis: 'percentage' | 'standards';
  bands: GradeBand[];
  passPercent: number | null;
  aggregate: 'percentage' | 'gpa' | 'credit_gpa' | 'none';
  decimals: number;
  gpaScale?: number;
}

export interface Component {
  id: string;
  subjectId: string;
  subjectName: string;
  name: string;
  maxMarks: number;
  passMarks: number | null;
  credits: number | null;
  examDate: string | null;
  startsAt: string | null;
  endsAt: string | null;
  roomName: string | null;
}

export interface Assessment {
  id: string;
  groupId: string;
  groupName: string;
  termId: string | null;
  name: string;
  kind: AssessmentKind;
  startsOn: string;
  endsOn: string | null;
  lockOn: string | null;
  locked: boolean;
  canManage: boolean;
  components: Component[];
}

export interface SubjectResult {
  subjectId: string;
  subjectName?: string | null;
  status: 'graded' | 'exempt' | 'missing';
  percent: number | null;
  grade: string | null;
  points: number | null;
  credits: number | null;
  passed: boolean | null;
  assessments: {
    assessmentId: string;
    score: number;
    max: number;
    percent: number | null;
    absent: boolean;
  }[];
  parts: { name: string; percent: number | null; grade: string | null }[];
}

export interface Attendance {
  total: number;
  present: number;
  late: number;
  percent: number | null;
}

export const kindLabel = (k: string) => t(`assessment.kind.${k as AssessmentKind}`);
export const sheetLabel = (s: SheetStatus) => t(`marks.status.${s}`);
export const outcomeLabel = (o: string) =>
  t(`results.outcome.${o as 'pass' | 'fail' | 'incomplete'}`);

export const num = (n: number | null | undefined, digits = 2) =>
  n === null || n === undefined
    ? '—'
    : new Intl.NumberFormat(undefined, { maximumFractionDigits: digits }).format(n);

export const dateTime = (iso: string | null | undefined) =>
  iso
    ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
        new Date(iso),
      )
    : '—';

/** `datetime-local` input value for an ISO instant, in the browser's time zone. */
export const localInput = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

export interface QuestionOption {
  id: string;
  text: string;
}

export interface Question {
  id: string;
  groupId: string;
  groupName: string;
  subjectId: string;
  subjectName: string;
  text: string;
  options: QuestionOption[];
  /** Option ids. */
  correct: string[];
  marks: number;
  difficulty: 'easy' | 'medium' | 'hard' | null;
  tags: string[];
}

export type ShowScore = 'after_submit' | 'after_close' | 'never';

export interface OnlineTest {
  id: string;
  title: string;
  instructions: string | null;
  groupId: string;
  groupName: string;
  subjectId: string;
  subjectName: string;
  opensAt: string;
  closesAt: string;
  durationMinutes: number;
  shuffle: boolean;
  negativeMarking: number;
  showScore: ShowScore;
  status: 'draft' | 'published';
  componentId: string | null;
  publishedAt: string | null;
  attempts?: number;
}

export interface OnlineTestDetail extends OnlineTest {
  questions: {
    questionId: string;
    marks: number;
    text: string;
    options: QuestionOption[];
    correct: string[];
  }[];
  totalMarks: number;
}
