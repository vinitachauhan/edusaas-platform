import { describe, expect, it } from 'vitest';
import { baseEnvSchema, EnvValidationError, loadEnv, z } from '../src/index';

describe('loadEnv', () => {
  it('applies defaults', () => {
    const env = loadEnv(baseEnvSchema, {});
    expect(env.APP_ENV).toBe('local');
    expect(env.LOG_LEVEL).toBe('info');
  });

  it('lists every invalid variable without echoing values', () => {
    const schema = baseEnvSchema.extend({ DATABASE_URL: z.string().url() });
    try {
      loadEnv(schema, { APP_ENV: 'nope', DATABASE_URL: 'secret-not-a-url' });
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(EnvValidationError);
      const err = e as EnvValidationError;
      expect(err.issues).toHaveLength(2);
      expect(err.message).not.toContain('secret-not-a-url');
    }
  });
});

describe('loadDotEnv', () => {
  it('loads the nearest .env without overriding existing values', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { loadDotEnv } = await import('../src/index');
    const root = mkdtempSync(path.join(tmpdir(), 'eds-env-'));
    const nested = path.join(root, 'apps', 'api');
    mkdirSync(nested, { recursive: true });
    writeFileSync(path.join(root, '.env'), 'EDS_TEST_A=from-file\nEDS_TEST_B=from-file\n');
    process.env.EDS_TEST_B = 'from-env';
    expect(await loadDotEnv(nested)).toEqual([path.join(root, '.env')]);
    expect(process.env.EDS_TEST_A).toBe('from-file');
    expect(process.env.EDS_TEST_B).toBe('from-env');
  });

  it('loads ENV_FILE first, so its values win over .env', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { loadDotEnv } = await import('../src/index');
    const root = mkdtempSync(path.join(tmpdir(), 'eds-env-'));
    writeFileSync(path.join(root, '.env'), 'EDS_TEST_REGION=in\nEDS_TEST_SHARED=shared\n');
    writeFileSync(path.join(root, '.env.us'), 'EDS_TEST_REGION=us\n');
    process.env.ENV_FILE = '.env.us';
    try {
      expect(await loadDotEnv(root)).toEqual([path.join(root, '.env.us'), path.join(root, '.env')]);
      expect(process.env.EDS_TEST_REGION).toBe('us');
      expect(process.env.EDS_TEST_SHARED).toBe('shared');
      process.env.ENV_FILE = '.env.missing';
      await expect(loadDotEnv(root)).rejects.toThrow(/ENV_FILE/);
    } finally {
      delete process.env.ENV_FILE;
    }
  });
  it('treats an empty value as not set, so defaults and optional fields apply', () => {
    const schema = z.object({
      MODE: z.enum(['a', 'b']).optional(),
      DSN: z.string().url().optional(),
      PORT: z.coerce.number().default(4000),
    });
    expect(loadEnv(schema, { MODE: '', DSN: '', PORT: '' })).toEqual({ PORT: 4000 });
  });
});
