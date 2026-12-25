import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { generateAssertionKeyPair } from '@edusaas/identity';
import { AppModule } from '../src/app.module';
import { controlEnvSchema } from '../src/env';
import { AccessService } from '../src/staff/access.service';

describe('control plane /health', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const keys = await generateAssertionKeyPair();
    const env = controlEnvSchema.parse({
      CONTROL_DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
      IDENTIFIER_PEPPER: 'p'.repeat(32),
      CONTROL_PLANE_SERVICE_TOKEN: 'c'.repeat(32),
      CONTROL_ASSERTION_PRIVATE_KEY: keys.privateKeyPem,
      STAFF_MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      REGION_API_URLS: 'in=http://127.0.0.1:1',
      SWEEP_INTERVAL_SECONDS: '0',
    });
    const ref = await Test.createTestingModule({ imports: [AppModule.register(env)] })
      // The role-template sync at start-up needs the database; /health does not.
      .overrideProvider(AccessService)
      .useValue({})
      .compile();
    app = ref.createNestApplication({ logger: false });
    await app.init();
  });
  afterAll(async () => app?.close());

  it('answers without a session, and refuses console routes without one', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'control-plane' });
    await request(app.getHttpServer()).get('/v1/tenants').expect(401);
  });
});
