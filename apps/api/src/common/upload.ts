import type { Request } from 'express';
import { AppError, badRequest } from './errors';

/** Reads a raw upload body (`Content-Type` its type, `X-File-Name` its name), refusing more than `max` bytes. */
export async function readUpload(
  req: Request,
  max: number,
): Promise<{ bytes: Buffer; name: string; contentType: string }> {
  const contentType = (req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const tooLarge = () =>
    new AppError(413, 'too_large', `Files can be up to ${Math.round(max / 1024 / 1024)} MB`);
  if (Number(req.header('content-length') ?? 0) > max) throw tooLarge();
  let name = 'file';
  try {
    name = decodeURIComponent(req.header('x-file-name') ?? 'file');
  } catch {
    /* keep the default */
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > max) throw tooLarge();
    chunks.push(chunk);
  }
  if (size === 0) throw badRequest('empty_file', 'The file is empty');
  return { bytes: Buffer.concat(chunks), name: name.slice(0, 200), contentType };
}

/** The file's real type from its first bytes (PDF, PNG, JPEG, WebP), or null. */
export function sniffType(bytes: Buffer): string | null {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

export const safeFileName = (name: string) =>
  name
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120) || 'file';
