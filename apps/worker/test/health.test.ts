import 'reflect-metadata';
import { type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../src/app.module';
import { workerEnvSchema } from '../src/env';

describe('worker without Redis', () => {
  let app: INestApplication;
  beforeAll(async () => {
    const ref = await Test.createTestingModule({
      imports: [AppModule.register(workerEnvSchema.parse({}))],
    }).compile();
    app = ref.createNestApplication();
    await app.init();
  });
  afterAll(async () => app?.close());

  it('starts and reports queues disabled', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body).toMatchObject({ status: 'ok', service: 'worker', queues: 'disabled' });
  });
});
