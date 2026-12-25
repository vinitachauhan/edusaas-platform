import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { loadDotEnv } from '@edusaas/config';
import { AppModule } from './app.module';
import { readAuthEdgeEnv } from './env';

async function bootstrap() {
  await loadDotEnv();
  const env = readAuthEdgeEnv();
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(env));
  app.set('trust proxy', env.APP_ENV === 'local' ? false : 1);
  app.enableCors({ origin: env.CORS_ORIGINS.split(',').map((o) => o.trim()), credentials: true });
  app.enableShutdownHooks();
  await app.listen(env.AUTH_EDGE_PORT);
  Logger.log(`Auth edge listening on http://localhost:${env.AUTH_EDGE_PORT}`, 'Bootstrap');
}

void bootstrap();
