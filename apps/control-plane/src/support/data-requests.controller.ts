import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, uuid } from '@edusaas/http';
import { RequirePlatform, Staff } from '../infra/decorators';
import type { StaffContext } from '../infra/staff.guard';
import { DataRequestsService } from './data-requests.service';

const MANAGE = 'platform.data_requests.manage';

/** Tenant exports, deletions and forwarded DPDP requests (ADR 0006 §10). */
@Controller('v1/data-requests')
export class DataRequestsController {
  constructor(private readonly requests: DataRequestsService) {}

  @Get()
  @RequirePlatform(MANAGE, 'platform.tenants.delete')
  list(@Query() q: unknown) {
    const f = parse(
      z.object({
        status: z
          .enum([
            'open',
            'received',
            'awaiting_confirmation',
            'awaiting_approval',
            'scheduled',
            'in_progress',
            'completed',
            'rejected',
            'cancelled',
            'failed',
          ])
          .optional(),
        kind: z.enum(['tenant_export', 'tenant_deletion', 'dpdp_forward']).optional(),
        tenantId: uuid.optional(),
      }),
      q,
    );
    return this.requests.list(f);
  }

  @Get(':id')
  @RequirePlatform(MANAGE, 'platform.tenants.delete')
  get(@Param('id') id: string) {
    return this.requests.view(parse(uuid, id));
  }

  @Post('export')
  @RequirePlatform(MANAGE)
  exportTenant(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.requests.requestExport(parse(z.object({ tenantId: uuid }), body).tenantId, {
      staff: me,
    });
  }

  /** Recorded on the owner's behalf (e.g. a signed letter); the owner still confirms in the app. */
  @Post('deletion')
  @RequirePlatform('platform.tenants.delete')
  deletion(@Staff() me: StaffContext, @Body() body: unknown) {
    return this.requests.requestDeletion(
      parse(z.object({ tenantId: uuid }), body).tenantId,
      { staff: me },
      null,
    );
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePlatform('platform.tenants.delete')
  approve(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.requests.approveDeletion(me, parse(uuid, id));
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePlatform(MANAGE, 'platform.tenants.delete')
  cancel(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.requests.cancel({ staff: me }, parse(uuid, id));
  }

  @Post(':id/download')
  @HttpCode(200)
  @RequirePlatform(MANAGE)
  download(@Staff() me: StaffContext, @Param('id') id: string) {
    return this.requests.downloadUrl(me, parse(uuid, id));
  }

  @Post('dpdp')
  @RequirePlatform(MANAGE)
  forward(@Staff() me: StaffContext, @Body() body: unknown) {
    const b = parse(
      z.object({
        tenantId: uuid,
        kind: z.enum(['access', 'correction', 'erasure', 'grievance', 'nomination']),
        subjectName: z.string().trim().min(1).max(200),
        subjectContact: z.string().trim().max(254).nullable().default(null),
        description: z.string().trim().min(1).max(10_000),
      }),
      body,
    );
    const { tenantId, ...f } = b;
    return this.requests.forwardDpdp(me, tenantId, f);
  }

  @Get('privacy-summary/:tenantId')
  @RequirePlatform(MANAGE)
  privacySummary(@Param('tenantId') tenantId: string) {
    return this.requests.privacySummary(parse(uuid, tenantId));
  }
}
