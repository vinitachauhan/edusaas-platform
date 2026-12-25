import { Controller, Get, Inject, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from '@edusaas/config';
import {
  detectFormat,
  importFileKey,
  importTemplateHeader,
  MAX_IMPORT_BYTES,
  SheetError,
  csvLine,
  writeXlsx,
} from '@edusaas/data-jobs';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { badRequest, conflict, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { termsFor } from '../common/tenant-data';
import { readUpload } from '../common/upload';
import { parse, uuid } from '../common/validation';
import { DataJobsService, DOWNLOAD_TTL_SECONDS } from '../data/data-jobs.service';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const PERMISSION = 'org.import';

/**
 * Bulk import of students (with parents) and staff from CSV or XLSX (ADR 0007 §6).
 * The upload becomes a background job; its result and error report are read here.
 */
@Controller('v1/imports')
export class ImportsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly jobs: DataJobsService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
  ) {}

  /** Raw file as the body; `?entity=students|staff&mode=validate|import&branchId=&academicYearId=`. */
  @Post()
  @RequirePermission(PERMISSION)
  async upload(
    @Query() q: Record<string, string>,
    @Req() req: Request,
    @Ctx() ctx: RequestContext,
  ) {
    const tenant = requireTenant(ctx);
    const p = parse(
      z.object({
        entity: z.enum(['students', 'staff']),
        mode: z.enum(['validate', 'import']).default('validate'),
        branchId: uuid.optional(),
        academicYearId: uuid.optional(),
      }),
      q,
    );
    // Whole-organisation importers may name branches per row; branch importers only their own.
    const tenantWide = this.authz.can(ctx, PERMISSION, {});
    if (!tenantWide) {
      if (!p.branchId) throw badRequest('branch_required', 'Choose the branch to import into');
      this.authz.authorize(ctx, PERMISSION, { branchId: p.branchId });
    }
    this.authz.authorize(
      ctx,
      p.entity === 'students' ? 'students.manage' : 'staff.manage',
      p.branchId ? { branchId: p.branchId } : {},
    );
    const file = await readUpload(req, MAX_IMPORT_BYTES);
    let format;
    try {
      format = detectFormat(file.bytes, file.name);
    } catch (e) {
      if (e instanceof SheetError) throw badRequest('unsupported_file', e.message);
      throw e;
    }
    const job = await this.db.run(ctx, async (trx) => {
      if (p.branchId) {
        const b = await trx
          .selectFrom('app.branch')
          .select('id')
          .where('id', '=', p.branchId)
          .executeTakeFirst();
        if (!b) throw notFound('Branch');
      }
      const running = await trx
        .selectFrom('app.data_job')
        .select('id')
        .where('kind', '=', 'import')
        .where('status', 'in', ['queued', 'running'])
        .where('created_at', '>', new Date(Date.now() - 60 * 60_000))
        .executeTakeFirst();
      if (running)
        throw conflict('import_running', 'Another import is still running. Wait for it to finish');
      const j = await this.jobs.create(trx, tenant.tenantId, {
        kind: 'import',
        params: {},
        requestedByUserId: requireSession(ctx).userId,
      });
      const fileKey = importFileKey(tenant.tenantId, j.id, format);
      await trx
        .updateTable('app.data_job')
        .set({
          params: JSON.stringify({
            entity: p.entity,
            mode: p.mode,
            format,
            fileKey,
            filename: file.name,
            branchId: p.branchId ?? null,
            lockBranch: !tenantWide,
            academicYearId: p.academicYearId ?? null,
          }) as never,
        })
        .where('id', '=', j.id)
        .execute();
      await this.storage.put(fileKey, file.bytes, {
        contentType:
          format === 'csv'
            ? 'text/csv'
            : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      await this.audit.record(
        trx,
        ctx,
        'import.started',
        { type: 'data_job', id: j.id },
        {
          entity: p.entity,
          mode: p.mode,
          format,
          bytes: file.bytes.length,
        },
      );
      return j;
    });
    this.jobs.wake(tenant.tenantId, job.id);
    return { id: job.id, status: 'queued' };
  }

  @Get()
  @RequirePermission(PERMISSION)
  async list(@Ctx() ctx: RequestContext) {
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.data_job')
        .select([
          'id',
          'status',
          'params',
          'result',
          'error',
          'created_at',
          'finished_at',
          'requested_by_user_id',
        ])
        .where('kind', '=', 'import')
        .orderBy('created_at', 'desc')
        .limit(30)
        .execute();
      const tenantWide = this.authz.can(ctx, PERMISSION, {});
      const me = requireSession(ctx).userId;
      return rows
        .filter((r) => tenantWide || r.requested_by_user_id === me)
        .map((r) => this.view(r));
    });
  }

  /** The downloadable template, with the organisation's own level names as columns. */
  @Get('template')
  @RequirePermission(PERMISSION)
  template(@Query() q: Record<string, string>, @Ctx() ctx: RequestContext, @Res() res: Response) {
    const p = parse(
      z.object({
        entity: z.enum(['students', 'staff']),
        format: z.enum(['csv', 'xlsx']).default('csv'),
      }),
      q,
    );
    const header = importTemplateHeader(p.entity, termsFor(requireTenant(ctx)));
    const name = `${p.entity}-import-template.${p.format}`;
    res.setHeader('content-disposition', `attachment; filename="${name}"`);
    res.setHeader('cache-control', 'private, no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    if (p.format === 'xlsx') {
      res.setHeader(
        'content-type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.send(Buffer.from(writeXlsx([header])));
    } else {
      res.setHeader('content-type', 'text/csv; charset=utf-8');
      res.send(`\ufeff${csvLine(header)}`);
    }
  }

  @Get(':jobId')
  @RequirePermission(PERMISSION)
  async get(@Param('jobId') jobId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, jobId);
    return this.db.run(ctx, async (trx) => this.view(await this.load(ctx, trx, id)));
  }

  /** A 15-minute link to the error report (row, column, value, message). */
  @Get(':jobId/errors')
  @RequirePermission(PERMISSION)
  async errors(@Param('jobId') jobId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, jobId);
    const job = await this.db.run(ctx, (trx) => this.load(ctx, trx, id));
    const key = (job.result as { errorReportKey?: string } | null)?.errorReportKey;
    if (job.status !== 'succeeded' || !key)
      throw conflict('no_report', 'This import has no error report');
    const url = await this.storage.signedUrl(key, {
      expiresInSeconds: DOWNLOAD_TTL_SECONDS,
      filename: `import-errors-${id.slice(0, 8)}.csv`,
    });
    return { url, expiresAt: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000).toISOString() };
  }

  private async load(ctx: RequestContext, trx: TenantTrx, id: string) {
    const j = await trx
      .selectFrom('app.data_job')
      .select([
        'id',
        'status',
        'params',
        'result',
        'error',
        'created_at',
        'finished_at',
        'requested_by_user_id',
      ])
      .where('id', '=', id)
      .where('kind', '=', 'import')
      .executeTakeFirst();
    // Branch importers see only their own imports.
    if (
      !j ||
      (!this.authz.can(ctx, PERMISSION, {}) &&
        j.requested_by_user_id !== requireSession(ctx).userId)
    )
      throw notFound('Import');
    return j;
  }

  private view(j: {
    id: string;
    status: string;
    params: Record<string, unknown>;
    result: Record<string, unknown> | null;
    error: string | null;
    created_at: Date;
    finished_at: Date | null;
  }) {
    const result = j.result
      ? { ...j.result, errorReportKey: undefined, hasErrorReport: !!j.result.errorReportKey }
      : null;
    return {
      id: j.id,
      status: j.status,
      entity: j.params.entity,
      mode: j.params.mode,
      filename: j.params.filename ?? null,
      result,
      error: j.error,
      createdAt: j.created_at,
      finishedAt: j.finished_at,
    };
  }
}
