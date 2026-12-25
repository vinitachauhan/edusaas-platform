import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateAssertionKeyPair } from '@edusaas/identity';
import { AppModule } from '../src/app.module';
import { authEdgeEnvSchema } from '../src/env';

describe('auth-edge GET /health', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const keys = await generateAssertionKeyPair();
    // The database pool connects lazily, so a placeholder URL is enough for /health.
    const env = authEdgeEnvSchema.parse({
      GLOBAL_DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
      IDENTIFIER_PEPPER: 'p'.repeat(32),
      EDGE_ASSERTION_PRIVATE_KEY: keys.privateKeyPem,
      INTERNAL_SERVICE_TOKEN: 'x'.repeat(32),
      REGION_API_URLS: 'in=http://127.0.0.1:1,us=http://127.0.0.1:2',
    });
    const ref = await Test.createTestingModule({ imports: [AppModule.register(env)] }).compile();
    app = ref.createNestApplication();
    await app.init();
  });
  afterAll(async () => app?.close());

  it('is healthy', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'auth-edge' });
  });

  it('refuses the tenant switcher without an edge session', async () => {
    await request(app.getHttpServer()).get('/v1/tenants').expect(401);
  });

  it('refuses internal routes without the service token', async () => {
    await request(app.getHttpServer()).post('/internal/v1/persons/resolve').send({}).expect(401);
  });
});
