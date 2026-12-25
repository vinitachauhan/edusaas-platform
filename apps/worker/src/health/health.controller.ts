import { Controller, Get, Inject } from '@nestjs/common';
import { WORKER_ENV, type WorkerEnv } from '../env';

@Controller('health')
export class HealthController {
  constructor(@Inject(WORKER_ENV) private readonly env: WorkerEnv) {}

  @Get()
  check() {
    return {
      status: 'ok' as const,
      service: 'worker' as const,
      region: this.env.REGION,
      queues: this.env.REDIS_URL ? 'enabled' : 'disabled',
      time: new Date().toISOString(),
    };
  }
}
