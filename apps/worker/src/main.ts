import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { loadDotEnv } from '@edusaas/config';
import { AppModule } from './app.module';
import { readWorkerEnv } from './env';

async function bootstrap() {
  await loadDotEnv();
  const env = readWorkerEnv();
  if (!env.REDIS_URL) {
    if (env.APP_ENV !== 'local') throw new Error('REDIS_URL is required outside local development');
    Logger.warn(
      'REDIS_URL not set: queues disabled (start Redis with docker compose to enable)',
      'Bootstrap',
    );
  }
  // The HTTP server exists only for health checks (ECS / load balancer).
  const app = await NestFactory.create(AppModule.register(env));
  app.enableShutdownHooks();
  await app.listen(env.WORKER_HEALTH_PORT);
  Logger.log(
    `Worker (${env.REGION}) health on http://localhost:${env.WORKER_HEALTH_PORT}/health`,
    'Bootstrap',
  );
}

void bootstrap();
