import { expect, type Page, test } from '@playwright/test';

/**
 * The script policy of the exported sites (docs/security/findings.md F-03): every page
 * loads and hydrates under it, and script that was not part of the build never runs.
 * Served by eds-site-serve, which answers like CloudFront (same rewrite, same headers).
 */

const WEB = 'http://localhost:3000';
const ADMIN = 'http://localhost:3001';

/** Starts recording CSP violations before any of the page's own script runs. */
async function watchViolations(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __violations: string[] };
    w.__violations = [];
    document.addEventListener('securitypolicyviolation', (e) =>
      w.__violations.push(`${e.effectiveDirective} ${e.blockedURI}`),
    );
  });
}
const violations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __violations: string[] }).__violations);

const PAGES = [
  `${WEB}/`,
  `${WEB}/sign-in`,
  `${WEB}/signup`,
  `${WEB}/status`,
  `${WEB}/fees`,
  `${WEB}/billing/invoice?id=x`,
  `${WEB}/live/room`,
  `${WEB}/live/watch`,
  `${WEB}/settings/api-keys`,
  `${ADMIN}/`,
  `${ADMIN}/sign-in`,
  `${ADMIN}/tenants`,
];

test.describe('script policy', () => {
  for (const url of PAGES)
    test(`${url.replace(/^http:\/\/localhost:/, ':')} hydrates with no violation`, async ({
      page,
    }) => {
      await watchViolations(page);
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const res = await page.goto(url);
      expect(res?.status()).toBe(200);
      expect(res?.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res?.headers()['x-frame-options']).toBe('DENY');
      // As served: once applied, a <meta> policy holds for the document even if React
      // later replaces the <head> on a client-side navigation.
      const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(
        await res!.text(),
      )?.[1];
      expect(policy).toMatch(/^script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')+; /);
      // Hydrated: React has attached to the page's elements.
      await page.waitForLoadState('networkidle');
      await expect
        .poll(() =>
          page.evaluate(() =>
            [...document.querySelectorAll('body *')].some((el) =>
              Object.keys(el).some((k) => k.startsWith('__react')),
            ),
          ),
        )
        .toBe(true);
      expect(await violations(page)).toEqual([]);
      expect(errors).toEqual([]);
    });

  test('an injected inline script or handler does not run', async ({ page }) => {
    await watchViolations(page);
    await page.goto(`${WEB}/sign-in`);
    await page.evaluate(() => {
      const s = document.createElement('script');
      s.textContent = 'window.__pwned = 1';
      document.body.append(s);
      const img = document.createElement('img');
      img.setAttribute('onerror', 'window.__pwned = 2');
      img.src = '/does-not-exist.png';
      document.body.append(img);
      const ext = document.createElement('script');
      ext.src = 'https://example.com/x.js';
      document.body.append(ext);
    });
    await expect.poll(async () => (await violations(page)).length).toBeGreaterThanOrEqual(3);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned)).toBe(
      undefined,
    );
  });

  test('pages answer at their clean address, missing ones with the 404 page', async ({
    request,
  }) => {
    const missing = await request.get(`${WEB}/no-such-page`);
    expect(missing.status()).toBe(404);
    expect(await missing.text()).toContain('Content-Security-Policy');
    expect((await request.get(`${WEB}/sw.js`)).headers()['cache-control']).toBe('no-cache');
    expect((await request.get(`${ADMIN}/`)).headers()['x-robots-tag']).toBe('noindex, nofollow');
  });
});
