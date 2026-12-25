/**
 * Certificate and ID card templates (ADR 0007 §8). A template is plain text with
 * {{placeholders}} and three bits of markup, parsed before values are filled in,
 * so nothing a value contains can become markup or HTML:
 *   "# Heading"   a heading line
 *   "**bold**"    bold text inside a line
 *   a blank line  a new paragraph
 *   "---"         a signature line
 */
export const CERTIFICATE_PLACEHOLDERS = [
  'organisation.name',
  'branch.name',
  'branch.address',
  'student.name',
  'student.admissionNo',
  'student.rollNo',
  'student.dateOfBirth',
  'student.gender',
  'student.admittedOn',
  'student.bloodGroup',
  'student.phone',
  'student.address',
  'group',
  'academicYear',
  'guardian.name',
  'guardian.phone',
  'serial',
  'issuedOn',
  'reason',
  'leavingDate',
  'conduct',
] as const;
export type CertificatePlaceholder = (typeof CERTIFICATE_PLACEHOLDERS)[number];

export type CertificateValues = Partial<Record<CertificatePlaceholder, string>>;

export interface Span {
  text: string;
  bold: boolean;
}
export type Block =
  | { type: 'heading'; spans: Span[] }
  | { type: 'paragraph'; lines: Span[][] }
  | { type: 'signature' };

const PLACEHOLDER = /\{\{\s*([a-zA-Z.]+)\s*\}\}/g;
const KNOWN = new Set<string>(CERTIFICATE_PLACEHOLDERS);

/** Placeholders used in a template that we do not know (shown as errors in the editor). */
export function unknownPlaceholders(body: string): string[] {
  const out = new Set<string>();
  for (const m of body.matchAll(PLACEHOLDER)) if (!KNOWN.has(m[1]!)) out.add(m[1]!);
  return [...out];
}

function fill(text: string, values: CertificateValues): string {
  return text.replace(PLACEHOLDER, (_all, key: string) =>
    KNOWN.has(key) ? (values[key as CertificatePlaceholder] ?? '') : '',
  );
}

function spans(line: string, values: CertificateValues): Span[] {
  const parts = line.split('**');
  // An even number of parts means the last ** has no partner: it stays literal text.
  const unmatched = parts.length % 2 === 0;
  const out: Span[] = [];
  parts.forEach((p, i) => {
    const literalTail = unmatched && i === parts.length - 1;
    const text = fill(literalTail ? `**${p}` : p, values);
    if (text) out.push({ text, bold: i % 2 === 1 && !literalTail });
  });
  return out;
}

/** Parses the template, then fills each piece of text with its values. */
export function renderCertificate(body: string, values: CertificateValues): Block[] {
  const blocks: Block[] = [];
  let para: Span[][] = [];
  const flush = () => {
    if (para.length) blocks.push({ type: 'paragraph', lines: para });
    para = [];
  };
  for (const raw of body.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      flush();
    } else if (line.trim() === '---') {
      flush();
      blocks.push({ type: 'signature' });
    } else if (line.startsWith('# ')) {
      flush();
      blocks.push({ type: 'heading', spans: spans(line.slice(2), values) });
    } else {
      para.push(spans(line, values));
    }
  }
  flush();
  return blocks;
}

/** The plain text of a rendered certificate (for search, previews and tests). */
export function certificateText(blocks: readonly Block[]): string {
  return blocks
    .map((b) =>
      b.type === 'signature'
        ? '---'
        : b.type === 'heading'
          ? b.spans.map((s) => s.text).join('')
          : b.lines.map((l) => l.map((s) => s.text).join('')).join('\n'),
    )
    .join('\n\n');
}

export const DEFAULT_CERTIFICATE_TEMPLATES: readonly {
  kind: 'id_card' | 'transfer_certificate' | 'bonafide';
  name: string;
  title: string;
  body: string;
}[] = [
  {
    kind: 'id_card',
    name: 'Student ID card',
    title: 'Identity card',
    body: [
      '# {{organisation.name}}',
      '**{{student.name}}**',
      '{{group}}',
      'Admission no. {{student.admissionNo}}',
      'Date of birth {{student.dateOfBirth}} · Blood group {{student.bloodGroup}}',
      'Parent: {{guardian.name}} · {{guardian.phone}}',
      '',
      'Valid for {{academicYear}} · Card {{serial}}',
    ].join('\n'),
  },
  {
    kind: 'bonafide',
    name: 'Bonafide certificate',
    title: 'Bonafide certificate',
    body: [
      '# {{organisation.name}}',
      '{{branch.name}}, {{branch.address}}',
      '',
      'Certificate no. {{serial}} · Date {{issuedOn}}',
      '',
      'This is to certify that **{{student.name}}**, admission number {{student.admissionNo}}, child of {{guardian.name}}, is a bonafide student of this institution, studying in {{group}} during {{academicYear}}. Their date of birth as per our records is {{student.dateOfBirth}}.',
      '',
      'This certificate is issued on request for the purpose of {{reason}}.',
      '',
      '---',
      'Principal / Head of institution',
    ].join('\n'),
  },
  {
    kind: 'transfer_certificate',
    name: 'Transfer certificate',
    title: 'Transfer certificate',
    body: [
      '# {{organisation.name}}',
      '{{branch.name}}, {{branch.address}}',
      '',
      'TC no. {{serial}} · Date of issue {{issuedOn}}',
      '',
      'Name of student: **{{student.name}}**',
      'Admission no.: {{student.admissionNo}}',
      'Parent or guardian: {{guardian.name}}',
      'Date of birth: {{student.dateOfBirth}}',
      'Date of admission: {{student.admittedOn}}',
      'Class or group last studied: {{group}} ({{academicYear}})',
      'Date of leaving: {{leavingDate}}',
      'Reason for leaving: {{reason}}',
      'General conduct: {{conduct}}',
      '',
      '---',
      'Principal / Head of institution',
    ].join('\n'),
  },
];
