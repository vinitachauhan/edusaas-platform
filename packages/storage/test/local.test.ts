import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertKey, createStorage, LocalStorage, StorageNotFound } from '../src/index';

let root: string;
let storage: LocalStorage;
const SECRET = 'x'.repeat(40);

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'eds-storage-'));
  storage = new LocalStorage({ root, publicUrl: 'http://localhost:4000', signingSecret: SECRET });
});
afterAll(() => rm(root, { recursive: true, force: true }));

const text = async (r: Readable) => {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
};

describe('local storage', () => {
  it('stores streams and buffers and reports sizes', async () => {
    expect(
      await storage.put('t1/exports/a.txt', Readable.from(['hello ', 'world']), {
        contentType: 'text/plain',
      }),
    ).toEqual({ size: 11 });
    await storage.put('t1/exports/b.txt', Buffer.from('second'), { contentType: 'text/plain' });
    expect(await text(await storage.get('t1/exports/a.txt'))).toBe('hello world');
    expect(await storage.size('t1/exports/b.txt')).toBe(6);
    expect(await storage.size('t1/missing')).toBeNull();
    await expect(storage.get('t1/missing')).rejects.toBeInstanceOf(StorageNotFound);
  });

  it('deletes one tenant’s prefix and leaves others', async () => {
    await storage.put('t2/x.txt', Buffer.from('keep'), { contentType: 'text/plain' });
    expect(await storage.deletePrefix('t1')).toBe(2);
    expect(await storage.size('t1/exports/a.txt')).toBeNull();
    expect(await storage.size('t2/x.txt')).toBe(4);
  });

  it('signs download URLs that cannot be altered or reused late', async () => {
    const url = new URL(
      await storage.signedUrl('t2/x.txt', { expiresInSeconds: 60, filename: 'My Export.zip' }),
    );
    expect(url.pathname).toBe('/v1/files/t2/x.txt');
    const q = Object.fromEntries(url.searchParams) as { exp: string; name: string; sig: string };
    expect(q.name).toBe('My_Export.zip');
    expect(storage.verify('t2/x.txt', q)).toBe('My_Export.zip');
    expect(storage.verify('t2/other.txt', q)).toBeNull();
    expect(storage.verify('t2/x.txt', { ...q, name: 'evil.html' })).toBeNull();
    expect(storage.verify('t2/x.txt', q, (Number(q.exp) + 1) * 1000)).toBeNull();
  });

  it('refuses keys that escape the folder', () => {
    for (const bad of ['../etc/passwd', '/abs', 't1/../t2', 'a//b', 'a/./b', ''])
      expect(() => assertKey(bad)).toThrow();
    expect(assertKey('t1/exports/2027-01-01_ab12.zip')).toBe('t1/exports/2027-01-01_ab12.zip');
  });

  it('is refused in staging and production', () => {
    expect(() =>
      createStorage({
        APP_ENV: 'production',
        STORAGE_DRIVER: 'local',
        STORAGE_LOCAL_DIR: root,
        STORAGE_PUBLIC_URL: 'http://x',
        STORAGE_SIGNING_SECRET: SECRET,
      }),
    ).toThrow(/not allowed/);
  });
});
