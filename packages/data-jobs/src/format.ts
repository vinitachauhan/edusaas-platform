/** Plain JSON values for an export: dates as ISO strings, bytes as hex, bigint as text. */
export function plain(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (Buffer.isBuffer(value)) return `\\x${value.toString('hex')}`;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)]));
  return value;
}

export const jsonLine = (row: Record<string, unknown>, columns: readonly string[]) =>
  `${JSON.stringify(Object.fromEntries(columns.map((c) => [c, plain(row[c])])))}\n`;

/** Spreadsheet formula injection guard: a cell that starts with one of these is prefixed with '. */
const FORMULA = /^[=+\-@\t\r]/;

export function csvCell(value: unknown): string {
  const v = plain(value);
  if (v === null) return '';
  let s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (FORMULA.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const csvLine = (cells: readonly unknown[]) => `${cells.map(csvCell).join(',')}\r\n`;
