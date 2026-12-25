import { Controller, Get, Inject, Query } from '@nestjs/common';
import { z } from '@edusaas/config';
import { parse, uuid } from '@edusaas/http';
import { RequirePlatform } from '../infra/decorators';
import { CONTROL_DB, type ControlDb } from '../infra/tokens';
import { PlatformAudit } from './platform-audit.service';

const PAGE = 100;

@RequirePlatform('platform.audit.view')
@Controller('v1/audit')
export class AuditController {
  constructor(
    @Inject(CONTROL_DB) private readonly db: ControlDb,
    private readonly audit: PlatformAudit,
  ) {}

  /** Newest first; page backwards with `before` (a sequence number). */
  @Get()
  async list(@Query() query: unknown) {
    const q = parse(
      z.object({
        action: z.string().max(100).optional(),
        tenantId: uuid.optional(),
        staffId: uuid.optional(),
        before: z.coerce.number().int().positive().optional(),
      }),
      query,
    );
    const rows = await this.db
      .selectFrom('platform.audit_log')
      .select([
        'seq',
        'occurred_at',
        'actor_type',
        'actor_staff_id',
        'actor_label',
        'action',
        'target_type',
        'target_id',
        'tenant_id',
        'metadata',
        'ip',
      ])
      .$if(!!q.action, (b) =>
        b.where('action', 'like', `${q.action!.replace(/[\\%_]/g, (c) => `\\${c}`)}%`),
      )
      .$if(!!q.tenantId, (b) => b.where('tenant_id', '=', q.tenantId!))
      .$if(!!q.staffId, (b) => b.where('actor_staff_id', '=', q.staffId!))
      .$if(!!q.before, (b) => b.where('seq', '<', String(q.before)))
      .orderBy('seq', 'desc')
      .limit(PAGE + 1)
      .execute();
    return {
      entries: rows.slice(0, PAGE).map((r) => ({
        seq: Number(r.seq),
        at: r.occurred_at,
        actorType: r.actor_type,
        actorStaffId: r.actor_staff_id,
        actor: r.actor_label,
        action: r.action,
        target: r.target_type ? { type: r.target_type, id: r.target_id } : null,
        tenantId: r.tenant_id,
        metadata: r.metadata,
        ip: r.ip,
      })),
      nextBefore: rows.length > PAGE ? Number(rows[PAGE - 1]!.seq) : null,
    };
  }

  @Get('verify')
  async verify() {
    const broken = await this.audit.verify();
    return { intact: broken === null, firstBrokenSeq: broken === null ? null : Number(broken) };
  }
}
