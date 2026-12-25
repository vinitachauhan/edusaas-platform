/**
 * Legal documents an organisation accepts (ADR 0015 section 8). A new version is a
 * new entry date: organisations are asked to accept it, and the old acceptance
 * stays on record. The texts are drafts until counsel signs them off
 * (docs/legal/README.md); they are served by the web app under /legal/.
 */
export interface LegalDocument {
  key: string;
  version: string;
  title: string;
  /** Path on the web app. */
  path: string;
  /** Countries whose organisations must accept it; null = every organisation. */
  countries: string[] | null;
}

export const LEGAL_DOCUMENTS: readonly LegalDocument[] = [
  {
    key: 'dpa',
    version: '2026-12-25',
    title: 'Data Processing Agreement',
    path: '/legal/dpa-2026-12-25.html',
    countries: null,
  },
  {
    key: 'us_student_privacy',
    version: '2026-12-25',
    title: 'US Student Data Privacy Terms (FERPA, COPPA, SOPIPA and state laws)',
    path: '/legal/us-student-privacy-2026-12-25.html',
    countries: ['US'],
  },
];

export const documentsFor = (country: string) =>
  LEGAL_DOCUMENTS.filter((d) => !d.countries || d.countries.includes(country));
