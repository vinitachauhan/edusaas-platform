/**
 * Parsers for what devices produce (ADR 0014 section 1). Each turns a device's own
 * format into the API's shapes; anything it cannot read is reported, never guessed.
 */

export type Direction = 'in' | 'out' | 'unknown';

/** One punch as the API takes it: the enrolled code, an ISO instant, a direction. */
export interface Punch {
  code: string;
  at: string;
  direction: Direction;
}

/** One GPS fix as the API takes it. */
export interface Fix {
  latitude: number;
  longitude: number;
  at: string;
  speedKmh?: number | null;
  heading?: number | null;
  accuracyM?: number | null;
}

export interface ParseResult<T> {
  items: T[];
  /** Lines that could not be read, with their 1-based line numbers. */
  rejected: { line: number; text: string; reason: string }[];
}

const OFFSET = /^([+-])(\d{2}):?(\d{2})$/;

/**
 * Terminals keep local wall-clock time with no zone. `utcOffset` ("+05:30", "-0500")
 * says which; the result is an ISO instant in UTC.
 */
export function localToIso(local: string, utcOffset: string): string | null {
  const m = local.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  const o = utcOffset.match(OFFSET);
  if (!m || !o) return null;
  const [, y, mo, d, h, mi, s] = m;
  const sign = o[1] === '-' ? -1 : 1;
  const offsetMin = sign * (Number(o[2]) * 60 + Number(o[3]));
  const utc = Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!, s ? +s : 0) - offsetMin * 60_000;
  const date = new Date(utc);
  // Reject impossible dates (2026-02-31) rather than letting them roll over.
  const back = new Date(utc + offsetMin * 60_000);
  if (back.getUTCMonth() !== +mo! - 1 || back.getUTCDate() !== +d!) return null;
  return date.toISOString();
}

/**
 * ZKTeco-style attendance logs (ATTLOG): tab- or space-separated
 * `PIN  YYYY-MM-DD HH:MM:SS  verify  status  workcode…`. Status 0 (check-in), 3 (back
 * from break) and 4 (overtime in) are "in"; 1, 2 and 5 are "out"; anything else unknown.
 */
export function parseAttlog(text: string, utcOffset: string): ParseResult<Punch> {
  const items: Punch[] = [];
  const rejected: ParseResult<Punch>['rejected'] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line) return;
    const m = line.match(
      /^(\S+)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)(?:\s+(\d+))?(?:\s+(\d+))?/,
    );
    if (!m) return rejected.push({ line: i + 1, text: raw, reason: 'not an ATTLOG line' });
    const at = localToIso(m[2]!.replace(/\s+/, ' '), utcOffset);
    if (!at) return rejected.push({ line: i + 1, text: raw, reason: 'bad date or time' });
    const status = m[4] === undefined ? undefined : Number(m[4]);
    const direction: Direction =
      status === undefined
        ? 'unknown'
        : [0, 3, 4].includes(status)
          ? 'in'
          : [1, 2, 5].includes(status)
            ? 'out'
            : 'unknown';
    items.push({ code: m[1]!, at, direction });
  });
  return { items, rejected };
}

/** Splits one CSV line, honouring double quotes ("a ""quoted"" word"). */
export function splitCsvLine(line: string, sep = ','): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

export interface CsvOptions {
  utcOffset: string;
  /** Header names (case ignored). Defaults cover common exports. */
  codeColumn?: string;
  timeColumn?: string;
  directionColumn?: string;
  separator?: string;
}

/**
 * A CSV export with a header row: a code column, a "YYYY-MM-DD HH:MM[:SS]" (or ISO with
 * a zone) time column and, optionally, a direction column (in/out, check-in/check-out, 0/1).
 */
export function parseCsv(text: string, opts: CsvOptions): ParseResult<Punch> {
  const lines = text.split(/\r?\n/);
  const items: Punch[] = [];
  const rejected: ParseResult<Punch>['rejected'] = [];
  const headerAt = lines.findIndex((l) => l.trim());
  if (headerAt < 0) return { items, rejected };
  const sep =
    opts.separator ??
    (lines[headerAt]!.includes(';') && !lines[headerAt]!.includes(',') ? ';' : ',');
  const header = splitCsvLine(lines[headerAt]!, sep).map((h) => h.toLowerCase());
  const find = (wanted: string | undefined, fallbacks: string[]) =>
    header.findIndex((h) => (wanted ? h === wanted.toLowerCase() : fallbacks.includes(h)));
  const codeAt = find(opts.codeColumn, [
    'code',
    'card',
    'card no',
    'user id',
    'userid',
    'pin',
    'id',
  ]);
  const timeAt = find(opts.timeColumn, [
    'time',
    'datetime',
    'date time',
    'punch time',
    'timestamp',
  ]);
  const dirAt = find(opts.directionColumn, ['direction', 'status', 'state', 'in/out']);
  if (codeAt < 0 || timeAt < 0) {
    rejected.push({ line: headerAt + 1, text: lines[headerAt]!, reason: 'no code or time column' });
    return { items, rejected };
  }
  for (let i = headerAt + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    if (!raw.trim()) continue;
    const cells = splitCsvLine(raw, sep);
    const code = cells[codeAt] ?? '';
    const time = cells[timeAt] ?? '';
    if (!code) {
      rejected.push({ line: i + 1, text: raw, reason: 'no code' });
      continue;
    }
    const at =
      /[zZ]|[+-]\d{2}:?\d{2}$/.test(time) && !Number.isNaN(Date.parse(time))
        ? new Date(time).toISOString()
        : localToIso(time, opts.utcOffset);
    if (!at) {
      rejected.push({ line: i + 1, text: raw, reason: 'bad date or time' });
      continue;
    }
    const d = (dirAt >= 0 ? (cells[dirAt] ?? '') : '').toLowerCase();
    const direction: Direction = ['in', 'check-in', 'checkin', 'c/in', '0', 'entry'].includes(d)
      ? 'in'
      : ['out', 'check-out', 'checkout', 'c/out', '1', 'exit'].includes(d)
        ? 'out'
        : 'unknown';
    items.push({ code, at, direction });
  }
  return { items, rejected };
}

/**
 * The OsmAnd/Traccar HTTP report many trackers and tracker apps send:
 * `?id=..&lat=..&lon=..&timestamp=..&speed=..&bearing=..&accuracy=..`. `timestamp` is
 * Unix seconds (or milliseconds, or ISO); `speed` is in knots, as Traccar's OsmAnd
 * protocol defines it.
 */
export function parseOsmAnd(
  query: string | URLSearchParams,
): { deviceId: string | null; fix: Fix } | null {
  const q = typeof query === 'string' ? new URLSearchParams(query.replace(/^.*\?/, '')) : query;
  const lat = Number(q.get('lat'));
  const lon = Number(q.get('lon') ?? q.get('lng'));
  if (!q.get('lat') || !(q.get('lon') ?? q.get('lng'))) return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    return null;
  const ts = q.get('timestamp');
  let at: Date;
  if (!ts) at = new Date();
  else if (/^\d+$/.test(ts)) at = new Date(ts.length > 11 ? Number(ts) : Number(ts) * 1000);
  else at = new Date(ts);
  if (Number.isNaN(at.getTime())) return null;
  const num = (k: string) => {
    const v = q.get(k);
    if (v === null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const knots = num('speed');
  const bearing = num('bearing') ?? num('heading');
  return {
    deviceId: q.get('id') ?? q.get('deviceid'),
    fix: {
      latitude: lat,
      longitude: lon,
      at: at.toISOString(),
      speedKmh: knots === null ? null : Math.max(0, Math.round(knots * 1.852 * 10) / 10),
      heading: bearing === null ? null : ((bearing % 360) + 360) % 360,
      accuracyM: num('accuracy'),
    },
  };
}
