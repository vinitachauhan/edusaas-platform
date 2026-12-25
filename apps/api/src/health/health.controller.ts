import { Controller, Get, Inject } from '@nestjs/common';
import { sql } from 'kysely';
import { Public } from '../authz/decorators';
import { AppError } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { Lifecycle } from '../infra/lifecycle';
import { TenantPools } from '../tenancy/tenant-pools.service';

export interface HealthResponse {
  status: 'ok';
  service: 'api';
  region: string;
  env: string;
  time: string;
}

/** Liveness and readiness probes for the load balancer and ECS. Unauthenticated, no tenant data. */
@Public()
@Controller('health')
export class HealthController {
  constructor(
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(Lifecycle) private readonly life: Lifecycle,
    @Inject(TenantPools) private readonly pools: TenantPools,
  ) {}

  /**
   * Readiness (the target group's health check, ADR 0015 section 6): 503 while the
   * task drains for a deploy, or when it cannot reach a database it serves.
   */
  @Get('ready')
  async ready() {
    if (this.life.draining)
      throw new AppError(503, 'draining', 'This task is shutting down for a deploy');
    const databases: Record<string, 'ok' | 'down'> = {};
    await Promise.all(
      this.pools.all().map(async (p) => {
        try {
          await sql`select 1`.execute(p.app);
          databases[p.key ?? 'shared'] = 'ok';
        } catch {
          databases[p.key ?? 'shared'] = 'down';
        }
      }),
    );
    if (databases.shared !== 'ok')
      throw new AppError(503, 'database_down', 'The regional database is unreachable');
    // A dedicated database being down affects only its tenant: stay in service for the rest.
    return { status: 'ready', service: 'api', databases };
  }

  @Get()
  check(): HealthResponse {
    return {
      status: 'ok',
      service: 'api',
      region: this.env.REGION,
      env: this.env.APP_ENV,
      time: new Date().toISOString(),
    };
  }
}
