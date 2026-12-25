import { Controller, Get, Inject } from '@nestjs/common';
import { AUTH_EDGE_ENV, type AuthEdgeEnv } from '../env';
import { Public } from '../infra/decorators';

@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(AUTH_EDGE_ENV) private readonly env: AuthEdgeEnv) {}

  @Get()
  check() {
    return {
      status: 'ok' as const,
      service: 'auth-edge' as const,
      env: this.env.APP_ENV,
      time: new Date().toISOString(),
    };
  }
}
