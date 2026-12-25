/**
 * Just enough MIME (RFC 5322, 2045–2047) to turn a raw support email into the fields
 * the support desk needs: sender, subject, message id and the plain text. Attachments
 * are ignored (the desk takes them in-app). No dependencies, so the Lambda stays small.
 */

export interface ParsedEmail {
  from: string | null;
  fromName: string | null;
  subject: string;
  text: string;
  messageId: string | null;
  /** An auto-reply, bounce or bulk mail: never opens a ticket (no mail loops). */
  automatic: boolean;
}

type Headers = Map<string, string>;

const MAX_DEPTH = 8;

function splitHeaderBody(raw: string): [string, string] {
  const m = /\r?\n\r?\n/.exec(raw);
  return m ? [raw.slice(0, m.index), raw.slice(m.index + m[0].length)] : [raw, ''];
}

function parseHeaders(block: string): Headers {
  const headers: Headers = new Map();
  for (const line of block.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    if (!headers.has(key)) headers.set(key, line.slice(i + 1).trim());
  }
  return headers;
}

function decodeBytes(bytes: Buffer, charset: string | undefined): string {
  try {
    return new TextDecoder((charset ?? 'utf-8').trim().toLowerCase()).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const qpBytes = (s: string) =>
  Buffer.from(
    s.replace(/=([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))),
    'latin1',
  );

/** RFC 2047 encoded words, and raw 8-bit UTF-8 in headers (SMTPUTF8). */
export function decodeHeader(value: string): string {
  const v = /[\x80-\xff]/.test(value) ? Buffer.from(value, 'latin1').toString('utf8') : value;
  return v
    .replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?)/g, '$1')
    .replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (_, cs: string, enc: string, txt: string) =>
      decodeBytes(
        enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : qpBytes(txt.replace(/_/g, ' ')),
        cs.split('*')[0],
      ),
    );
}

function contentType(value: string | undefined): {
  type: string;
  params: Record<string, string>;
} {
  const [type = 'text/plain', ...rest] = (value ?? 'text/plain').split(';');
  const params: Record<string, string> = {};
  for (const r of rest) {
    const m = /^\s*([^=\s]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;]+))/.exec(r);
    if (m) params[m[1]!.toLowerCase()] = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return { type: type.trim().toLowerCase() || 'text/plain', params };
}

function decodeBody(body: string, headers: Headers): string {
  const enc = (headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  const bytes =
    enc === 'base64'
      ? Buffer.from(body.replace(/[^A-Za-z0-9+/=]/g, ''), 'base64')
      : enc === 'quoted-printable'
        ? qpBytes(body.replace(/=\r?\n/g, ''))
        : Buffer.from(body, 'latin1');
  return decodeBytes(bytes, contentType(headers.get('content-type')).params.charset);
}

function multipartParts(body: string, boundary: string): string[] {
  const delim = `--${boundary}`;
  const parts: string[] = [];
  let current: string[] | null = null;
  for (const line of body.split(/\r?\n/)) {
    if (line.startsWith(`${delim}--`)) {
      if (current) parts.push(current.join('\r\n'));
      return parts;
    }
    if (line.startsWith(delim) && line.slice(delim.length).trim() === '') {
      if (current) parts.push(current.join('\r\n'));
      current = [];
      continue;
    }
    current?.push(line);
  }
  if (current) parts.push(current.join('\r\n'));
  return parts;
}

interface Found {
  plain?: string;
  html?: string;
}

function collect(headers: Headers, body: string, depth: number, found: Found): void {
  if (depth > MAX_DEPTH) return;
  if (/^\s*attachment/i.test(headers.get('content-disposition') ?? '')) return;
  const { type, params } = contentType(headers.get('content-type'));
  if (type.startsWith('multipart/')) {
    if (!params.boundary) return;
    for (const part of multipartParts(body, params.boundary)) {
      const [h, b] = splitHeaderBody(part);
      collect(parseHeaders(h), b, depth + 1, found);
    }
  } else if (type === 'text/plain' && found.plain === undefined) {
    found.plain = decodeBody(body, headers);
  } else if (type === 'text/html' && found.html === undefined) {
    found.html = decodeBody(body, headers);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1));
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseAddress(value: string): { address: string; name: string | null } | null {
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(value);
  if (angle) {
    const name = value
      .slice(0, angle.index)
      .trim()
      .replace(/^"([\s\S]*)"$/, '$1')
      .replace(/\\(.)/g, '$1')
      .trim();
    return { address: angle[1]!.toLowerCase(), name: name || null };
  }
  const bare = /([^\s<>(),;:"]+@[^\s<>(),;:"]+)/.exec(value);
  if (!bare) return null;
  const comment = /\(([^)]*)\)/.exec(value)?.[1]?.trim();
  return { address: bare[1]!.toLowerCase(), name: comment || null };
}

function isAutomatic(headers: Headers): boolean {
  const auto = headers.get('auto-submitted');
  if (auto && auto.toLowerCase() !== 'no') return true;
  if (headers.has('x-autoreply') || headers.has('x-autorespond')) return true;
  if (/^(bulk|junk|auto_reply)$/i.test(headers.get('precedence') ?? '')) return true;
  return contentType(headers.get('content-type')).type === 'multipart/report';
}

/** `raw` is the message as bytes, or as a latin1 ("binary") string. */
export function parseEmail(raw: Buffer | string): ParsedEmail {
  const text = typeof raw === 'string' ? raw : raw.toString('latin1');
  const [head, body] = splitHeaderBody(text);
  const headers = parseHeaders(head);
  const from = parseAddress(decodeHeader(headers.get('from') ?? ''));
  const found: Found = {};
  collect(headers, body, 0, found);
  const plain = found.plain ?? (found.html !== undefined ? htmlToText(found.html) : '');
  return {
    from: from?.address ?? null,
    fromName: from?.name ?? null,
    subject: decodeHeader(headers.get('subject') ?? '').trim(),
    text: plain.replace(/\r\n/g, '\n').trim(),
    messageId: headers.get('message-id')?.trim() || null,
    automatic: isAutomatic(headers),
  };
}
