import { Controller, Get, Inject } from '@nestjs/common';
import { CONTROL_ENV, type ControlEnv } from '../env';
import { Public } from '../infra/decorators';

@Controller('health')
export class HealthController {
  constructor(@Inject(CONTROL_ENV) private readonly env: ControlEnv) {}

  @Public()
  @Get()
  health() {
    return { status: 'ok', service: 'control-plane', env: this.env.APP_ENV };
  }
}
