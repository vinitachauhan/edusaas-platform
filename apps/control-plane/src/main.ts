import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadDotEnv } from '@edusaas/config';
import { AppModule } from './app.module';
import { readControlEnv } from './env';
import { configureControlApp } from './setup';

async function bootstrap() {
  await loadDotEnv();
  const env = readControlEnv();
  // Raw bodies are kept for gateway webhook signatures (ADR 0005).
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(env), {
    rawBody: true,
  });
  configureControlApp(app, env);
  app.enableShutdownHooks();
  await app.listen(env.CONTROL_PLANE_PORT);
  Logger.log(`Control plane listening on http://localhost:${env.CONTROL_PLANE_PORT}`, 'Bootstrap');
}

void bootstrap();
