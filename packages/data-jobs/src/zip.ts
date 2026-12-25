import { createHash } from 'node:crypto';
import { Zip, ZipDeflate } from 'fflate';

/** One file in the archive: its text arrives in chunks so large tables never sit in memory. */
export interface ZipEntry {
  path: string;
  chunks: AsyncIterable<string>;
}

export interface WrittenEntry {
  path: string;
  bytes: number;
  sha256: string;
}

const encoder = new TextEncoder();

/**
 * Streams a ZIP archive. Entries are deflated one after another; the caller pulls
 * compressed bytes as they are produced. `written` lists each entry's size and SHA-256
 * (of the uncompressed content) once it is complete, for the manifest.
 *
 * ZIP64 is not written, so one archive is limited to 4 GB (ADR 0006, consequences).
 */
export function zipStream(
  entries: AsyncIterable<ZipEntry>,
  written: WrittenEntry[] = [],
): AsyncGenerator<Uint8Array> {
  return (async function* () {
    const out: Uint8Array[] = [];
    let failure: Error | null = null;
    let done = false;
    const zip = new Zip((err, chunk, final) => {
      if (err) failure = err;
      else out.push(chunk);
      if (final) done = true;
    });
    const drain = function* () {
      if (failure) throw failure;
      while (out.length) yield out.shift()!;
    };
    for await (const e of entries) {
      const file = new ZipDeflate(e.path, { level: 6 });
      zip.add(file);
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const text of e.chunks) {
        if (!text) continue;
        const data = encoder.encode(text);
        hash.update(data);
        bytes += data.length;
        file.push(data);
        yield* drain();
      }
      file.push(new Uint8Array(0), true);
      written.push({ path: e.path, bytes, sha256: hash.digest('hex') });
      yield* drain();
    }
    zip.end();
    yield* drain();
    if (!done) throw new Error('ZIP stream did not finish');
  })();
}

/** A single-chunk entry. */
export const textEntry = (path: string, text: string): ZipEntry => ({
  path,
  chunks: (async function* () {
    yield text;
  })(),
});
