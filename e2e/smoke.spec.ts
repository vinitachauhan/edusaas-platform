import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

const WEB = 'http://localhost:3000';
const ADMIN = 'http://localhost:3001';

test.describe('tenant web app', () => {
  test('home page renders from translation files', async ({ page }) => {
    await page.goto(WEB);
    await expect(page.getByRole('heading', { level: 1, name: 'EduSaaS' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Sign in' })).toBeVisible();
  });

  test('serves an installable PWA manifest', async ({ request }) => {
    const res = await request.get(`${WEB}/manifest.webmanifest`);
    expect(res.ok()).toBe(true);
    expect(await res.json()).toMatchObject({ display: 'standalone', start_url: '/' });
  });

  test('has no WCAG 2.1 AA violations', async ({ page }) => {
    await page.goto(WEB);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(results.violations).toEqual([]);
  });
});

test.describe('admin console', () => {
  test('shows the internal-use banner and is never indexed', async ({ page }) => {
    const res = await page.goto(ADMIN);
    expect(res?.headers()['x-robots-tag']).toContain('noindex');
    await expect(page.getByRole('note')).toContainText('audit-logged');
  });

  test('has no WCAG 2.1 AA violations', async ({ page }) => {
    await page.goto(ADMIN);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    expect(results.violations).toEqual([]);
  });
});
