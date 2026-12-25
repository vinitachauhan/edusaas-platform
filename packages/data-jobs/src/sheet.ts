import { strToU8, unzipSync, zipSync } from 'fflate';

/**
 * Reads the rows of an uploaded CSV or XLSX file for imports (ADR 0007 §6).
 * Values only: formulas are not evaluated (an XLSX cell's cached value is used),
 * formatting is ignored. No third-party spreadsheet library: we only need cells.
 */
export class SheetError extends Error {}

export type SheetFormat = 'csv' | 'xlsx';
export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 20_000;
/** Uncompressed XLSX parts we are willing to inflate (zip-bomb guard). */
const MAX_INFLATED = 50 * 1024 * 1024;
const MAX_COLUMNS = 100;

export function detectFormat(bytes: Uint8Array, filename = ''): SheetFormat {
  const zip = bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (/\.xlsm$|\.xlsb$|\.xls$/i.test(filename))
    throw new SheetError(
      'Save the file as .xlsx or .csv (older and macro-enabled formats are not accepted)',
    );
  if (zip) return 'xlsx';
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf)
    throw new SheetError('This looks like an old .xls file. Save it as .xlsx or .csv');
  return 'csv';
}

/** Rows of cells (strings). Trailing empty rows are dropped. */
export function readSheet(bytes: Uint8Array, format: SheetFormat): string[][] {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new SheetError('The file is larger than 10 MB');
  const rows = format === 'xlsx' ? readXlsx(bytes) : readCsv(decodeText(bytes));
  while (rows.length && rows[rows.length - 1]!.every((c) => c.trim() === '')) rows.pop();
  if (rows.length - 1 > MAX_IMPORT_ROWS)
    throw new SheetError(
      `The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files`,
    );
  return rows;
}

function decodeText(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    throw new SheetError('The CSV file is not UTF-8. In Excel choose "CSV UTF-8" when saving');
  }
}

/** RFC 4180: quoted fields, doubled quotes, CRLF or LF; the delimiter is a comma or a semicolon (detected from the header). */
export function readCsv(text: string): string[][] {
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delimiter =
    (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
      if (row.length > MAX_COLUMNS) throw new SheetError(`More than ${MAX_COLUMNS} columns`);
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (quoted) throw new SheetError('A quoted value is not closed');
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ---------------------------------------------------------------- XLSX

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (all, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(parseInt(e.slice(1), 10));
    return XML_ENTITIES[e] ?? all;
  });
}

/** Text of every <t> inside an element (rich text runs are joined; phonetic runs skipped). */
function textOf(xml: string): string {
  const noPhonetic = xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  for (const m of noPhonetic.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += unescapeXml(m[1]!);
  return out;
}

function colIndex(ref: string): number {
  const letters = /^[A-Z]+/.exec(ref)?.[0] ?? '';
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Excel date serial (1900 system, with its 1900-02-29 bug) to YYYY-MM-DD. */
export function excelSerialToDate(serial: number): string {
  const ms = Math.round((serial - 25569) * 86_400_000);
  return new Date(ms).toISOString().slice(0, 10);
}

function readXlsx(bytes: Uint8Array): string[][] {
  let inflated = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) => {
        const wanted =
          f.name === 'xl/workbook.xml' ||
          f.name === 'xl/_rels/workbook.xml.rels' ||
          f.name === 'xl/sharedStrings.xml' ||
          f.name === 'xl/styles.xml' ||
          f.name === '[Content_Types].xml' ||
          /^xl\/worksheets\/sheet\d+\.xml$/.test(f.name);
        if (!wanted) return false;
        inflated += f.originalSize;
        if (inflated > MAX_INFLATED)
          throw new SheetError('The workbook is too large when unpacked');
        return true;
      },
    });
  } catch (e) {
    if (e instanceof SheetError) throw e;
    throw new SheetError('The file is not a readable .xlsx workbook');
  }
  const text = (name: string) => (files[name] ? new TextDecoder().decode(files[name]) : null);
  const types = text('[Content_Types].xml') ?? '';
  if (/macroEnabled/i.test(types)) throw new SheetError('Macro-enabled workbooks are not accepted');
  const workbook = text('xl/workbook.xml');
  if (!workbook) throw new SheetError('The file is not a readable .xlsx workbook');

  // The first sheet in workbook order, through its relationship id.
  const firstRid = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(workbook)?.[1];
  const rels = text('xl/_rels/workbook.xml.rels') ?? '';
  let target = 'worksheets/sheet1.xml';
  if (firstRid) {
    const rel = new RegExp(`<Relationship\\b[^>]*Id="${firstRid}"[^>]*/?>`).exec(rels)?.[0];
    const t = rel && /Target="([^"]+)"/.exec(rel)?.[1];
    if (t) target = t.replace(/^\/?xl\//, '');
  }
  const sheet = text(`xl/${target}`);
  if (!sheet) throw new SheetError('The workbook has no worksheet');

  const shared: string[] = [];
  const sst = text('xl/sharedStrings.xml');
  if (sst) for (const m of sst.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(textOf(m[1]!));

  // Which cell styles are dates, so date serials become YYYY-MM-DD.
  const dateStyles = new Set<number>();
  const styles = text('xl/styles.xml');
  if (styles) {
    const custom = new Map<number, string>();
    for (const m of styles.matchAll(/<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g))
      custom.set(Number(m[1]), unescapeXml(m[2]!));
    const xfs = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(styles)?.[1] ?? '';
    let i = 0;
    for (const m of xfs.matchAll(/<xf\b([^>]*)\/?>/g)) {
      const id = Number(/numFmtId="(\d+)"/.exec(m[1]!)?.[1] ?? 0);
      const code = custom.get(id);
      const builtInDate = (id >= 14 && id <= 22) || (id >= 45 && id <= 47);
      const customDate = !!code && /[dy]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]/g, ''));
      if (builtInDate || customDate) dateStyles.add(i);
      i++;
    }
  }

  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>|<row\b([^>]*)\/>/g)) {
    const attrs = rm[1] ?? rm[3] ?? '';
    const rIndex = Number(/\br="(\d+)"/.exec(attrs)?.[1] ?? rows.length + 1) - 1;
    while (rows.length < rIndex) rows.push([]);
    const cells: string[] = [];
    for (const cm of (rm[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = cm[1]!;
      const ref = /\br="([A-Z]+\d+)"/.exec(a)?.[1];
      const col = ref ? colIndex(ref) : cells.length;
      if (col >= MAX_COLUMNS) throw new SheetError(`More than ${MAX_COLUMNS} columns`);
      const type = /\bt="([^"]+)"/.exec(a)?.[1];
      const style = Number(/\bs="(\d+)"/.exec(a)?.[1] ?? -1);
      const inner = cm[2] ?? '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1];
      let value = '';
      if (type === 's') value = shared[Number(v)] ?? '';
      else if (type === 'inlineStr') value = textOf(inner);
      else if (type === 'str' || type === 'e') value = v ? unescapeXml(v) : '';
      else if (type === 'b') value = v === '1' ? 'TRUE' : 'FALSE';
      else if (v !== undefined) {
        const n = Number(v);
        value = dateStyles.has(style) && Number.isFinite(n) ? excelSerialToDate(n) : v;
      }
      while (cells.length < col) cells.push('');
      cells[col] = value;
    }
    rows.push(cells);
    if (rows.length > MAX_IMPORT_ROWS + 2) break;
  }
  return rows;
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function colName(i: number): string {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * A minimal one-sheet .xlsx writer (inline strings), for import templates and tests.
 * Readable by Excel, LibreOffice and Google Sheets.
 */
export function writeXlsx(rows: readonly (readonly string[])[]): Uint8Array {
  const sheetRows = rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">${r
          .map(
            (c, ci) =>
              `<c r="${colName(ci)}${ri + 1}" t="inlineStr"><is><t xml:space="preserve">${esc(c)}</t></is></c>`,
          )
          .join('')}</row>`,
    )
    .join('');
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Import" sheetId="1" r:id="rId1"/></sheets></workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`,
    ),
  });
}
