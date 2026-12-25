import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { describe, expect, it } from 'vitest';
import { generateAssertionKeyPair } from '@edusaas/identity';
import { AppModule } from '../src/app.module';
import { Public } from '../src/authz/decorators';
import { apiEnvSchema } from '../src/env';
import { gracefulShutdown, Lifecycle } from '../src/infra/lifecycle';

@Public()
@Controller('slow')
class SlowController {
  @Get()
  async slow() {
    await new Promise((r) => setTimeout(r, 600));
    return { done: true };
  }
}

/** Zero-downtime deploys (ADR 0015 section 6): drain on SIGTERM, then close. */
describe('graceful shutdown', () => {
  it('stops being ready, finishes in-flight requests, then closes', async () => {
    const keys = await generateAssertionKeyPair();
    const env = apiEnvSchema.parse({
      REGION: 'us',
      APP_ENV: 'dev',
      DATABASE_URL: 'postgres://u:p@127.0.0.1:1/none',
      DATABASE_AUTH_URL: 'postgres://u:p@127.0.0.1:1/none',
      AUTH_EDGE_URL: 'http://127.0.0.1:1',
      CONTROL_PLANE_URL: 'http://127.0.0.1:1',
      CONTROL_PLANE_SERVICE_TOKEN: 'c'.repeat(32),
      CONTROL_ASSERTION_PUBLIC_KEY: keys.publicKeyPem,
      INTERNAL_SERVICE_TOKEN: 'x'.repeat(32),
      EDGE_ASSERTION_PUBLIC_KEY: keys.publicKeyPem,
      IDENTIFIER_PEPPER: 'p'.repeat(32),
      MFA_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    });
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule.register(env)],
      controllers: [SlowController],
    }).compile();
    const app: INestApplication = moduleRef.createNestApplication({ logger: false });
    app.use(app.get(Lifecycle).track);
    await app.listen(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;

    // No database behind the placeholder URL: not ready, but alive.
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const notReady = await fetch(`${base}/health/ready`);
    expect(notReady.status).toBe(503);
    expect(((await notReady.json()) as { error: { code: string } }).error.code).toBe(
      'database_down',
    );

    const inFlight = fetch(`${base}/slow`);
    await new Promise((r) => setTimeout(r, 50));
    const shutdown = gracefulShutdown(app, { drainMs: 200, maxWaitMs: 5000 });
    await new Promise((r) => setTimeout(r, 50));
    const draining = await fetch(`${base}/health/ready`);
    expect(draining.status).toBe(503);
    expect(((await draining.json()) as { error: { code: string } }).error.code).toBe('draining');
    expect(draining.headers.get('connection')).toBe('close');

    const slow = await inFlight;
    expect(slow.status).toBe(200);
    expect(await slow.json()).toEqual({ done: true });
    await shutdown;
    await expect(fetch(`${base}/health`)).rejects.toThrow();
  });
});
