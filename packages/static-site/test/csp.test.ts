import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CspError, injectCsp, inlineScriptHashes, scriptPolicy } from '../src/csp';

const sha = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
const page = (head: string, body = '') =>
  `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/>${head}</head><body>${body}</body></html>`;

describe('script policy for exported pages', () => {
  it('hashes each inline script once, and only scripts a browser would run', () => {
    const html = page(
      '<script src="/_next/static/a.js" async></script><script>self.__next_f=[]</script>',
      '<script>self.__next_f.push([1,"é"])</script><script>self.__next_f=[]</script>' +
        '<script type="application/ld+json">{"a":1}</script><script type="module">go()</script>',
    );
    expect(inlineScriptHashes(html)).toEqual([
      sha('self.__next_f=[]'),
      sha('self.__next_f.push([1,"é"])'),
      sha('go()'),
    ]);
  });

  it('puts the policy right after the charset, before any script', () => {
    const out = injectCsp(page('<title>x</title><script>a()</script>'));
    expect(out).toContain(
      `<meta charSet="utf-8"/><meta http-equiv="Content-Security-Policy" content="script-src 'self' ${sha('a()')}; worker-src 'self' blob:; object-src 'none'; base-uri 'self'"/>`,
    );
  });

  it('a page without inline scripts allows only the site itself', () => {
    expect(scriptPolicy([])).toBe(
      "script-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'",
    );
  });

  it('refuses pages that a hash cannot protect, and a second run', () => {
    expect(() => injectCsp(page('', '<img src="x" onerror="alert(1)">'))).toThrow(CspError);
    expect(() => injectCsp(page('', '<a href="javascript:alert(1)">x</a>'))).toThrow(CspError);
    expect(() => injectCsp(injectCsp(page('')))).toThrow(/already/);
    expect(() => injectCsp('<html><body></body></html>')).toThrow(/head/);
  });

  it('does not mistake script text for markup', () => {
    expect(() => injectCsp(page('<script>if(a<b)x.onload=1</script>'))).not.toThrow();
  });
});
