/**
 * Rules for migrations that run while the previous release is still serving
 * (ADR 0015 section 6, expand and contract). From the launch baseline on, a
 * migration may only expand: the old code must keep working against the new
 * schema until every task runs the new code. Removing things is a later,
 * separate release (contract), marked so a reviewer sees it.
 *
 * A finding can be accepted with a comment in the migration naming the rule:
 *   // migrations-lint: allow drop-column (contract step for 2027_01_10_0002, old code gone)
 */

/** Migrations up to and including this one ran before launch, on empty databases. */
export const LAUNCH_BASELINE = '2026_12_25_0012_tenant_route_rls';

export interface LintFinding {
  migration: string;
  rule: string;
  message: string;
}

const RULES: { rule: string; test: RegExp; message: string }[] = [
  {
    rule: 'drop-column',
    test: /\bdrop\s+column\b/i,
    message: 'Dropping a column breaks the running release. Stop using it first, drop it later.',
  },
  {
    rule: 'drop-table',
    test: /\bdrop\s+table\b/i,
    message: 'Dropping a table breaks the running release. Contract in a later release.',
  },
  {
    rule: 'rename',
    test: /\brename\s+(column\s+)?\w+\s+to\b|\brename\s+to\b/i,
    message: 'Renames break the running release. Add the new name, copy, switch, drop later.',
  },
  {
    rule: 'alter-type',
    test: /\balter\s+column\s+\w+\s+(set\s+data\s+)?type\b/i,
    message: 'Changing a column type rewrites the table under a lock. Add a new column instead.',
  },
  {
    rule: 'set-not-null',
    test: /\bset\s+not\s+null\b/i,
    message:
      'SET NOT NULL scans the table under an exclusive lock and fails old inserts. Add a NOT VALID check, validate it, then set.',
  },
  {
    rule: 'not-null-without-default',
    test: /\badd\s+column\s+\w+\s+[\w\s()[\],]*?\bnot\s+null\b(?![^,)`]*\bdefault\b)/i,
    message: 'A NOT NULL column without a default fails the running release inserts.',
  },
  {
    rule: 'index-not-concurrent',
    test: /\bcreate\s+(unique\s+)?index\s+(?!concurrently\b)/i,
    message:
      'CREATE INDEX blocks writes on an existing table. Use CREATE INDEX CONCURRENTLY (outside a transaction); on a table created in the same migration, allow it.',
  },
  {
    rule: 'validate-inline',
    test: /\badd\s+constraint\b(?![^`;]*\bnot\s+valid\b)[^`;]*\b(foreign\s+key|check)\b/i,
    message: 'Add constraints NOT VALID, then VALIDATE CONSTRAINT separately (no long lock).',
  },
];

function allowed(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/migrations-lint:\s*allow\s+([a-z-]+(?:\s*,\s*[a-z-]+)*)/g))
    for (const r of m[1]!.split(',')) out.add(r.trim());
  return out;
}

/** Strips // and /* comments so prose in comments is not linted. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** Findings for one migration file (name without extension, full text). */
export function lintMigration(name: string, text: string): LintFinding[] {
  const out: LintFinding[] = [];
  // Applied migrations are history: they are not rewritten to satisfy newer rules.
  if (name <= LAUNCH_BASELINE) return out;
  // SQL must be ASCII (test clusters use WIN1252); comments are stripped first.
  if ([...code(text)].some((ch) => ch.charCodeAt(0) > 127))
    out.push({
      migration: name,
      rule: 'ascii-only',
      message: 'Migration code must be ASCII-only (the test clusters use WIN1252).',
    });
  const up = code(text).split(/export\s+async\s+function\s+down\b/)[0]!;
  const ok = allowed(text);
  for (const r of RULES)
    if (!ok.has(r.rule) && r.test.test(up))
      out.push({ migration: name, rule: r.rule, message: r.message });
  return out;
}
