import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, uuid } from '@edusaas/http';
import { Internal, RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { ImpersonationService } from './impersonation.service';

const note = z.object({ note: z.string().trim().max(1000).optional() });

@Controller('v1/impersonations')
export class ImpersonationController {
  constructor(private readonly impersonation: ImpersonationService) {}

  @RequirePlatform('platform.impersonation.request', 'platform.impersonation.approve')
  @Get()
  list(@Staff() me: StaffContext, @Query('status') status?: string) {
    const s = parse(
      z
        .enum(['pending', 'approved', 'rejected', 'cancelled', 'active', 'ended', 'expired'])
        .optional(),
      status,
    );
    return this.impersonation.list(me, s);
  }

  @RequirePlatform('platform.impersonation.request')
  @Post()
  request(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        tenantId: uuid,
        identifier: z.string().trim().min(3).max(254),
        ticketRef: z.string().trim().min(1).max(100),
        reason: z.string().trim().min(10).max(1000),
        durationMinutes: z.number().int().min(5).max(60).default(30),
      }),
      body,
    );
    return this.impersonation.request(me, b);
  }

  @RequirePlatform('platform.impersonation.approve')
  @Post(':id/approve')
  @HttpCode(200)
  approve(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.impersonation.decide(
      me,
      parse(uuid, id),
      true,
      parse(note, body ?? {}).note ?? null,
    );
  }

  @RequirePlatform('platform.impersonation.approve')
  @Post(':id/reject')
  @HttpCode(200)
  reject(@Staff() me: StaffContext, @Param('id') id: string, @Body() body: unknown) {
    return this.impersonation.decide(
      me,
      parse(uuid, id),
      false,
      parse(note, body ?? {}).note ?? null,
    );
  }

  @RequirePlatform('platform.impersonation.request')
  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.impersonation.cancel(me, parse(uuid, id));
  }

  @RequirePlatform('platform.impersonation.request')
  @Post(':id/start')
  @HttpCode(200)
  start(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.impersonation.start(me, parse(uuid, id));
  }

  @RequirePlatform('platform.impersonation.request', 'platform.impersonation.approve')
  @Post(':id/end')
  @HttpCode(200)
  end(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.impersonation.end(me, parse(uuid, id));
  }
}

/** Region → control plane: the staff member signed out of the impersonation session. */
@Internal()
@Controller('internal/v1/impersonations')
export class ImpersonationInternalController {
  constructor(private readonly impersonation: ImpersonationService) {}

  @Post(':id/ended')
  @HttpCode(204)
  async ended(@Param('id') id: string, @Body() body: unknown) {
    const b = parse(z.object({ reason: z.string().min(1).max(200) }), body);
    await this.impersonation.endedInRegion(parse(uuid, id), b.reason);
  }
}
