import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadDotEnv } from '@edusaas/config';
import { AppModule } from './app.module';
import { readApiEnv } from './env';
import { initErrorReporting } from './infra/error-reporting';
import { gracefulShutdown, Lifecycle } from './infra/lifecycle';

async function bootstrap() {
  await loadDotEnv();
  const env = readApiEnv();
  initErrorReporting(env);
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(env), {
    // Gateway webhooks are verified against the exact bytes received (ADR 0010 §6).
    rawBody: true,
  });
  // Behind the load balancer, req.ip must come from X-Forwarded-For (rate limits, audit).
  app.set('trust proxy', env.APP_ENV === 'local' ? false : 1);
  app.enableCors({ origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true });
  app.use(app.get(Lifecycle).track);
  // Not enableShutdownHooks(): it would close at once. Drain first (ADR 0015 section 6).
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => {
      void gracefulShutdown(app, {
        signal,
        drainMs: env.SHUTDOWN_DRAIN_SECONDS * 1000,
        maxWaitMs: 25_000,
      }).finally(() => process.exit(0));
    });
  await app.listen(env.API_PORT);
  Logger.log(`API (${env.REGION}) listening on http://localhost:${env.API_PORT}`, 'Bootstrap');
}

void bootstrap();
