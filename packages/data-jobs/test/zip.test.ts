import { createHash } from 'node:crypto';
import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { csvCell, csvLine, jsonLine, plain } from '../src/format';
import { textEntry, type WrittenEntry, zipStream, type ZipEntry } from '../src/zip';

async function collect(gen: AsyncIterable<Uint8Array>) {
  const parts: Uint8Array[] = [];
  for await (const p of gen) parts.push(p);
  return Buffer.concat(parts);
}

describe('zipStream', () => {
  it('writes a valid archive from chunked entries and records each file hash', async () => {
    const big = 'x'.repeat(10_000);
    const entries = (async function* (): AsyncGenerator<ZipEntry> {
      yield {
        path: 'json/app.thing.jsonl',
        chunks: (async function* () {
          for (let i = 0; i < 50; i++) yield `${JSON.stringify({ i, big })}\n`;
        })(),
      };
      yield textEntry('README.txt', 'hello');
    })();
    const written: WrittenEntry[] = [];
    const zip = await collect(zipStream(entries, written));
    const files = unzipSync(new Uint8Array(zip));
    expect(Object.keys(files).sort()).toEqual(['README.txt', 'json/app.thing.jsonl']);
    expect(strFromU8(files['README.txt']!)).toBe('hello');
    const lines = strFromU8(files['json/app.thing.jsonl']!).trim().split('\n');
    expect(lines).toHaveLength(50);
    const w = written.find((x) => x.path === 'json/app.thing.jsonl')!;
    expect(w.bytes).toBe(files['json/app.thing.jsonl']!.length);
    expect(w.sha256).toBe(
      createHash('sha256').update(files['json/app.thing.jsonl']!).digest('hex'),
    );
    // Compressed: repetitive content shrinks a lot.
    expect(zip.length).toBeLessThan(w.bytes / 10);
  });

  it('writes an empty entry', async () => {
    const written: WrittenEntry[] = [];
    const zip = await collect(
      zipStream(
        (async function* () {
          yield { path: 'empty.csv', chunks: (async function* () {})() };
        })(),
        written,
      ),
    );
    expect(unzipSync(new Uint8Array(zip))['empty.csv']).toHaveLength(0);
    expect(written[0]!.sha256).toBe(createHash('sha256').digest('hex'));
  });
});

describe('formatting', () => {
  it('guards spreadsheet formulas and quotes CSV cells', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+91 98765')).toBe("'+91 98765");
    expect(csvCell('-5')).toBe("'-5");
    expect(csvCell('@cmd')).toBe("'@cmd");
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell(null)).toBe('');
    expect(csvCell(5)).toBe('5');
    expect(csvLine(['a', null, { k: 1 }])).toBe('a,,"{""k"":1}"\r\n');
  });

  it('turns dates, bytes and bigint into plain JSON', () => {
    const d = new Date('2026-12-23T10:00:00Z');
    expect(plain(d)).toBe('2026-12-23T10:00:00.000Z');
    expect(plain(Buffer.from([1, 255]))).toBe('\\x01ff');
    expect(plain(10n)).toBe('10');
    expect(jsonLine({ b: 2, a: d, extra: 1 }, ['a', 'b'])).toBe(
      '{"a":"2026-12-23T10:00:00.000Z","b":2}\n',
    );
  });
});
