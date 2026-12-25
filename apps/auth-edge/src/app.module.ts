import { type DynamicModule, Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { createDb } from '@edusaas/db';
import { AppExceptionFilter, MemoryRateLimiter } from '@edusaas/http';
import { AssertionSigner, SsoRegistry, ssoConfigsFrom } from '@edusaas/identity';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from './env';
import { HealthController } from './health/health.controller';
import { EdgeGuard } from './infra/edge.guard';
import { RegionClient } from './infra/region.client';
import {
  ASSERTION_SIGNER,
  GLOBAL_DB,
  type GlobalDb,
  RATE_LIMITER,
  SSO_REGISTRY,
} from './infra/tokens';
import { EdgeInternalController } from './internal/internal.controller';
import { LoginController } from './login/login.controller';
import { SignupController } from './signup/signup.controller';
import { EdgeLoginService } from './login/login.service';
import { SsoController } from './sso/sso.controller';

@Module({})
export class AppModule implements OnApplicationShutdown {
  constructor(@Inject(GLOBAL_DB) private readonly db: GlobalDb) {}

  static register(env: AuthEdgeEnv): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController,
        LoginController,
        SignupController,
        SsoController,
        EdgeInternalController,
      ],
      providers: [
        { provide: AUTH_EDGE_ENV, useValue: env },
        {
          provide: GLOBAL_DB,
          useFactory: () =>
            createDb({
              connectionString: env.GLOBAL_DATABASE_URL,
              applicationName: 'edusaas-auth-edge',
            }),
        },
        // Redis-backed limits arrive with the edge's deployment (Phase 13); one instance runs until then.
        { provide: RATE_LIMITER, useValue: new MemoryRateLimiter() },
        {
          provide: ASSERTION_SIGNER,
          useFactory: () => AssertionSigner.fromPem(env.EDGE_ASSERTION_PRIVATE_KEY),
        },
        {
          provide: SSO_REGISTRY,
          useValue: new SsoRegistry(
            ssoConfigsFrom(
              {
                google: {
                  clientId: env.SSO_GOOGLE_CLIENT_ID,
                  clientSecret: env.SSO_GOOGLE_CLIENT_SECRET,
                  issuer: env.SSO_GOOGLE_ISSUER,
                },
                microsoft: {
                  clientId: env.SSO_MICROSOFT_CLIENT_ID,
                  clientSecret: env.SSO_MICROSOFT_CLIENT_SECRET,
                  issuer: env.SSO_MICROSOFT_ISSUER,
                },
              },
              (p) => new URL(`/v1/sso/${p}/callback`, env.AUTH_EDGE_PUBLIC_URL).toString(),
              env.APP_ENV === 'local',
            ),
          ),
        },
        RegionClient,
        EdgeLoginService,
        { provide: APP_GUARD, useClass: EdgeGuard },
        { provide: APP_FILTER, useClass: AppExceptionFilter },
      ],
    };
  }

  async onApplicationShutdown() {
    await this.db.destroy();
  }
}
