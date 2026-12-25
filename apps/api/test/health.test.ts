import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateAssertionKeyPair } from '@edusaas/identity';
import { AppModule } from '../src/app.module';
import { apiEnvSchema } from '../src/env';

// Database pools connect lazily, so placeholder URLs are enough for /health.
const testEnv = (publicKeyPem: string, extra: Record<string, string> = {}) =>
  apiEnvSchema.parse({
    REGION: 'us',
    APP_ENV: 'dev',
    DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
    DATABASE_AUTH_URL: 'postgres://u:p@127.0.0.1:1/none',
    AUTH_EDGE_URL: 'http://127.0.0.1:1',
    CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    CONTROL_PLANE_SERVICE_TOKEN: 'c'.repeat(32),
    CONTROL_ASSERTION_PUBLIC_KEY: publicKeyPem,
    INTERNAL_SERVICE_TOKEN: 'x'.repeat(32),
    EDGE_ASSERTION_PUBLIC_KEY: publicKeyPem,
    IDENTIFIER_PEPPER: 'p'.repeat(32),
    MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ...extra,
  });

describe('GET /health', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const keys = await generateAssertionKeyPair();
    const env = testEnv(keys.publicKeyPem);
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });
  afterAll(async () => app?.close());

  it('reports status and region', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'api', region: 'us', env: 'dev' });
  });

  it('refuses tenant routes without a session', async () => {
    const res = await request(app.getHttpServer()).get('/v1/tenant').expect(401);
    expect(res.body.error.code).toBe('unauthorized');
  });

  it('sends hardening headers on every answer, errors included (ADR 0015 section 7)', async () => {
    for (const [path, status] of [
      ['/health', 200],
      ['/v1/tenant', 401],
      ['/no-such-route', 404],
    ] as const) {
      const res = await request(app.getHttpServer()).get(path).expect(status);
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
      expect(res.headers['cache-control']).toBe('private, no-store');
    }
  });

  it('refuses internal routes without the service token', async () => {
    await request(app.getHttpServer())
      .get('/internal/v1/persons/00000000-0000-4000-8000-000000000000/memberships')
      .expect(401);
  });
});

describe('access log (ACCESS_LOG=true)', () => {
  it('writes one JSON line per request with the route pattern, never the URL', async () => {
    const keys = await generateAssertionKeyPair();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(testEnv(keys.publicKeyPem, { ACCESS_LOG: 'true' }))],
    }).compile();
    const app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      if (String(chunk).startsWith('{"t":"req"')) lines.push(String(chunk));
      return true;
    });
    try {
      await request(app.getHttpServer()).get('/health?email=someone@example.test').expect(200);
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      spy.mockRestore();
      await app.close();
    }
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({ method: 'GET', route: '/health', status: 200, tenantId: null });
    expect(lines[0]).not.toContain('example.test');
  });
});
