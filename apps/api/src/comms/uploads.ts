import {
  Controller,
  Get,
  Inject,
  Injectable,
  Logger,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from '@edusaas/config';
import type { FilePurpose } from '@edusaas/db';
import { AuthorizationService } from '../authz/authorization.service';
import { assertStorageFor } from '../billing/plan-limits';
import { badRequest, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { readUpload, safeFileName, sniffType } from '../common/upload';
import { parse, uuid } from '../common/validation';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';

const MB = 1024 * 1024;
const LINK_SECONDS = 5 * 60;
const ALLOWED = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** Who may upload for each purpose (they hold one of these somewhere), and how much. */
const RULES: Record<FilePurpose, { permissions: string[]; max: number; imagesOnly?: boolean }> = {
  notice: { permissions: ['notices.post'], max: 10 * MB },
  assignment: { permissions: ['assignments.manage'], max: 10 * MB },
  submission: { permissions: ['assignments.submit'], max: 10 * MB },
  material: { permissions: ['materials.manage'], max: 25 * MB },
  task: {
    permissions: ['service_tasks.manage', 'service_tasks.work'],
    max: 10 * MB,
    imagesOnly: true,
  },
  visitor: { permissions: ['visitors.manage'], max: 5 * MB, imagesOnly: true },
};
export const FILE_PURPOSES = Object.keys(RULES) as FilePurpose[];

export const fileKey = (tenantId: string, id: string) => `files/${tenantId}/uploads/${id}`;

/** Can the caller open the item a file is attached to? Each module registers its own rule. */
export type FileAccessRule = (
  ctx: RequestContext,
  trx: TenantTrx,
  ownerId: string,
) => Promise<boolean>;

/**
 * Phase 9 files (ADR 0011 §9): uploaded first, attached by the next request, served
 * through 5-minute signed links after the owning item's access check, and counted
 * towards the plan's storage. Files never attached are removed after a day.
 */
@Injectable()
export class UploadsService {
  private readonly logger = new Logger('Uploads');
  private readonly rules = new Map<FilePurpose, FileAccessRule>();

  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
  ) {}

  register(purpose: FilePurpose, rule: FileAccessRule) {
    this.rules.set(purpose, rule);
  }

  async upload(ctx: RequestContext, req: Request, purpose: FilePurpose) {
    const rule = RULES[purpose];
    for (const p of rule.permissions) this.authz.checkEntitlement(requireTenant(ctx), p);
    if (!rule.permissions.some((p) => this.authz.holdsAnywhere(ctx, p))) throw forbidden();
    const file = await readUpload(req, rule.max);
    const real = sniffType(file.bytes);
    if (!real || !(rule.imagesOnly ? IMAGES : ALLOWED).has(real))
      throw badRequest(
        'unsupported_type',
        rule.imagesOnly
          ? 'Upload a PNG, JPEG or WebP photo'
          : 'Upload a PDF, PNG, JPEG or WebP file',
      );
    const tenant = requireTenant(ctx);
    const name = safeFileName(file.name);
    return this.db.run(ctx, async (trx) => {
      await assertStorageFor(trx, tenant, file.bytes.length);
      const row = await trx
        .insertInto('app.stored_file')
        .values({
          tenant_id: tenant.tenantId,
          purpose,
          file_key: 'pending',
          filename: name,
          content_type: real,
          size_bytes: file.bytes.length,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const key = fileKey(tenant.tenantId, row.id);
      await this.storage.put(key, file.bytes, { contentType: real });
      await trx
        .updateTable('app.stored_file')
        .set({ file_key: key })
        .where('id', '=', row.id)
        .execute();
      return { fileId: row.id, filename: name, contentType: real, size: file.bytes.length };
    });
  }

  /**
   * Attaches the caller's own unattached files to an item. A file already on this
   * item is accepted again (a retried request); anything else is refused.
   */
  async attach(
    ctx: RequestContext,
    trx: TenantTrx,
    purpose: FilePurpose,
    ownerId: string,
    fileIds: readonly string[],
  ): Promise<void> {
    if (!fileIds.length) return;
    const userId = requireSession(ctx).userId;
    const rows = await trx
      .selectFrom('app.stored_file')
      .select(['id', 'purpose', 'owner_id', 'created_by_user_id'])
      .where('id', 'in', [...fileIds])
      .execute();
    for (const id of fileIds) {
      const f = rows.find((r) => r.id === id);
      if (
        !f ||
        f.purpose !== purpose ||
        f.created_by_user_id !== userId ||
        (f.owner_id && f.owner_id !== ownerId)
      )
        throw badRequest('file_not_found', 'Upload the file again and retry');
    }
    await trx
      .updateTable('app.stored_file')
      .set({ owner_id: ownerId, attached_at: new Date() })
      .where('id', 'in', [...fileIds])
      .where('owner_id', 'is', null)
      .execute();
  }

  /** File details for display, keyed by id. */
  async describe(trx: TenantTrx, ids: readonly (string | null)[]) {
    const wanted = [...new Set(ids.filter((i): i is string => !!i))];
    if (!wanted.length) return new Map<string, FileView>();
    const rows = await trx
      .selectFrom('app.stored_file')
      .select(['id', 'filename', 'content_type', 'size_bytes'])
      .where('id', 'in', wanted)
      .execute();
    return new Map(
      rows.map((r) => [
        r.id,
        { id: r.id, filename: r.filename, contentType: r.content_type, size: Number(r.size_bytes) },
      ]),
    );
  }

  async link(ctx: RequestContext, fileId: string) {
    const f = await this.db.run(ctx, async (trx) => {
      const row = await trx
        .selectFrom('app.stored_file')
        .selectAll()
        .where('id', '=', fileId)
        .executeTakeFirst();
      if (!row) throw notFound('File');
      if (!row.owner_id) {
        if (row.created_by_user_id !== requireSession(ctx).userId) throw notFound('File');
        return row;
      }
      const rule = this.rules.get(row.purpose);
      if (!rule || !(await rule(ctx, trx, row.owner_id))) throw notFound('File');
      return row;
    });
    const url = await this.storage.signedUrl(f.file_key, {
      expiresInSeconds: LINK_SECONDS,
      filename: f.filename,
    });
    return {
      url,
      filename: f.filename,
      contentType: f.content_type,
      expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString(),
    };
  }

  /** Removes files never attached after a day (communication clock). */
  async sweepUnattached(trx: TenantTrx): Promise<number> {
    const old = await trx
      .selectFrom('app.stored_file')
      .select(['id', 'file_key'])
      .where('owner_id', 'is', null)
      .where('created_at', '<', new Date(Date.now() - 24 * 3600_000))
      .limit(500)
      .execute();
    for (const f of old) {
      await this.storage
        .delete(f.file_key)
        .catch((e: Error) => this.logger.warn(`Could not delete ${f.file_key}: ${e.message}`));
      await trx.deleteFrom('app.stored_file').where('id', '=', f.id).execute();
    }
    return old.length;
  }

  /** Deletes the files of an item that is being removed. */
  async removeFor(trx: TenantTrx, ownerId: string): Promise<void> {
    const files = await trx
      .selectFrom('app.stored_file')
      .select(['id', 'file_key'])
      .where('owner_id', '=', ownerId)
      .execute();
    for (const f of files) {
      await this.storage.delete(f.file_key).catch(() => undefined);
      await trx.deleteFrom('app.stored_file').where('id', '=', f.id).execute();
    }
  }
}

export interface FileView {
  id: string;
  filename: string;
  contentType: string;
  size: number;
}

@Controller('v1/uploads')
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  /** Raw body upload (`Content-Type`, `X-File-Name`), as for documents. */
  @Post()
  upload(@Query() query: unknown, @Req() req: Request, @Ctx() ctx: RequestContext) {
    const q = parse(
      z.object({ purpose: z.enum(FILE_PURPOSES as [FilePurpose, ...FilePurpose[]]) }),
      query,
    );
    return this.uploads.upload(ctx, req, q.purpose);
  }

  @Get(':fileId/url')
  url(@Param('fileId') fileId: string, @Ctx() ctx: RequestContext) {
    return this.uploads.link(ctx, parse(uuid, fileId));
  }
}
