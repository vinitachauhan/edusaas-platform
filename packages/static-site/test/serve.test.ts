import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rewriteUri } from '../src/rewrite';
import { createSiteServer } from '../src/serve';

describe('the CloudFront address rewrite', () => {
  it.each([
    ['/', '/index.html'],
    ['/fees', '/fees.html'],
    ['/fees/mine', '/fees/mine.html'],
    ['/billing/', '/billing/index.html'],
    ['/_next/static/chunks/a.js', '/_next/static/chunks/a.js'],
    ['/fees.txt', '/fees.txt'],
    ['/legal/dpa.html', '/legal/dpa.html'],
  ])('%s → %s', (from, to) => expect(rewriteUri(from)).toBe(to));
});

describe('local site server', () => {
  let base: string;
  const close: (() => void)[] = [];
  beforeAll(async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'site-'));
    await mkdir(path.join(root, 'fees'));
    await writeFile(path.join(root, 'index.html'), 'home');
    await writeFile(path.join(root, 'fees.html'), 'fees');
    await writeFile(path.join(root, 'fees', 'mine.html'), 'mine');
    await writeFile(path.join(root, '404.html'), 'missing');
    await writeFile(path.join(root, 'sw.js'), 'sw');
    await writeFile(path.join(root, '..', 'secret.txt'), 'outside').catch(() => {});
    const server = createSiteServer(root, 'admin').listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close.push(() => server.close());
  });
  afterAll(() => close.forEach((c) => c()));

  it('serves pages by their clean address with the production headers', async () => {
    const r = await fetch(`${base}/fees/mine?x=1`);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('mine');
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('x-frame-options')).toBe('DENY');
    expect(r.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(r.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(await (await fetch(`${base}/`)).text()).toBe('home');
  });

  it('answers 404 with the site page for anything missing or outside the root', async () => {
    for (const p of ['/nope', '/%2e%2e/secret.txt', '/..%2fsecret.txt']) {
      const r = await fetch(base + p);
      expect(r.status).toBe(404);
      expect(await r.text()).toBe('missing');
    }
  });

  it('keeps the service worker fresh and refuses writes', async () => {
    expect((await fetch(`${base}/sw.js`)).headers.get('cache-control')).toBe('no-cache');
    expect((await fetch(`${base}/fees`, { method: 'POST' })).status).toBe(405);
  });
});
