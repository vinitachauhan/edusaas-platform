import { Controller, Delete, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { assertStorageFor } from '../billing/plan-limits';
import { RequirePermission } from '../authz/decorators';
import { badRequest, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { readUpload, safeFileName, sniffType } from '../common/upload';
import { isoDate } from '../common/tenant-data';
import { parse, uuid } from '../common/validation';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { PeopleService } from './people.service';

export const MAX_DOCUMENT = 10 * 1024 * 1024;
const LINK_SECONDS = 5 * 60;
const ALLOWED = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']);
const CATEGORIES = [
  'birth_certificate',
  'photo',
  'id_proof',
  'address_proof',
  'previous_marksheet',
  'transfer_certificate',
  'medical',
  'qualification',
  'consent_form',
  'other',
  // Staff records (ADR 0013 §6); contracts may carry an expiry date.
  'contract',
  'offer_letter',
  'experience_letter',
] as const;

export const documentKey = (tenantId: string, id: string) => `files/${tenantId}/documents/${id}`;

/**
 * Documents on student and staff records (ADR 0007 §5). Files are checked by their
 * first bytes, kept under the tenant's prefix, and handed out as 5-minute links only
 * after a scope check on the record they belong to.
 */
@Controller('v1')
export class DocumentsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
  ) {}

  /** Raw file as the body; `?category=&title=`, `X-File-Name` header. */
  @Post('students/:studentId/documents')
  @RequirePermission('students.manage')
  async uploadForStudent(
    @Param('studentId') studentId: string,
    @Query() q: Record<string, string>,
    @Req() req: Request,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, studentId);
    // The record first, so another tenant's id is a 404 whatever the query says.
    await this.db.run(ctx, (trx) => this.people.student(ctx, trx, id, 'students.manage'));
    const meta = this.meta(q);
    return this.store(ctx, req, meta, { student_id: id });
  }

  @Post('staff/:staffId/documents')
  @RequirePermission('staff.manage')
  async uploadForStaff(
    @Param('staffId') staffId: string,
    @Query() q: Record<string, string>,
    @Req() req: Request,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, staffId);
    // The record first, so another tenant's id is a 404 whatever the query says.
    await this.db.run(ctx, (trx) => this.staff(ctx, trx, id, 'staff.manage'));
    const meta = this.meta(q);
    return this.store(ctx, req, meta, { staff_id: id });
  }

  // No route-level permission: student documents need students.view, staff documents
  // staff.view, checked on the owning record below.
  @Get('documents/:documentId/url')
  async url(@Param('documentId') documentId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, documentId);
    const d = await this.db.run(ctx, async (trx) => {
      const doc = await this.owned(ctx, trx, id, 'view');
      await this.audit.record(trx, ctx, 'document.downloaded', { type: 'document', id });
      return doc;
    });
    const url = await this.storage.signedUrl(d.file_key, {
      expiresInSeconds: LINK_SECONDS,
      filename: d.filename,
    });
    return { url, expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString() };
  }

  @Delete('documents/:documentId')
  @HttpCode(204)
  async remove(@Param('documentId') documentId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, documentId);
    const d = await this.db.run(ctx, async (trx) => {
      const doc = await this.owned(ctx, trx, id, 'manage');
      await trx
        .updateTable('app.document')
        .set({ deleted_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'document.deleted',
        { type: 'document', id },
        { category: doc.category },
      );
      return doc;
    });
    await this.storage.delete(d.file_key).catch(() => undefined);
  }

  private meta(q: Record<string, string>) {
    return parse(
      z.object({
        category: z.enum(CATEGORIES),
        title: z.string().trim().min(1).max(200).optional(),
        expiresOn: isoDate.optional(),
      }),
      q,
    );
  }

  private async store(
    ctx: RequestContext,
    req: Request,
    meta: { category: (typeof CATEGORIES)[number]; title?: string; expiresOn?: string },
    owner: { student_id: string } | { staff_id: string },
  ) {
    const tenantId = requireTenant(ctx).tenantId;
    const file = await readUpload(req, MAX_DOCUMENT);
    const real = sniffType(file.bytes);
    if (!real || !ALLOWED.has(real))
      throw badRequest('unsupported_type', 'Upload a PDF, PNG, JPEG or WebP file');
    if (
      file.contentType &&
      file.contentType !== real &&
      file.contentType !== 'application/octet-stream'
    )
      throw badRequest('type_mismatch', 'The file does not match its declared type');
    const name = safeFileName(file.name);
    return this.db.run(ctx, async (trx) => {
      await assertStorageFor(trx, requireTenant(ctx), file.bytes.length);
      const row = await trx
        .insertInto('app.document')
        .values({
          tenant_id: tenantId,
          student_id: 'student_id' in owner ? owner.student_id : null,
          staff_id: 'staff_id' in owner ? owner.staff_id : null,
          category: meta.category,
          title: meta.title ?? name,
          expires_on: meta.expiresOn ?? null,
          file_key: 'pending',
          filename: name,
          content_type: real,
          size_bytes: file.bytes.length,
          uploaded_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      const key = documentKey(tenantId, row.id);
      await this.storage.put(key, file.bytes, { contentType: real });
      await trx
        .updateTable('app.document')
        .set({ file_key: key })
        .where('id', '=', row.id)
        .execute();
      await this.audit.record(
        trx,
        ctx,
        'document.uploaded',
        { type: 'document', id: row.id },
        {
          category: meta.category,
          ...owner,
        },
      );
      return { id: row.id, filename: name, contentType: real, size: file.bytes.length };
    });
  }

  private async staff(ctx: RequestContext, trx: TenantTrx, id: string, permission: string) {
    const s = await trx
      .selectFrom('app.staff')
      .select(['branch_id', 'department_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!s) throw notFound('Staff member');
    this.authz.authorize(ctx, permission, {
      branchId: s.branch_id,
      departmentIds: s.department_id ? [s.department_id] : [],
    });
  }

  /** The document, if the caller may see (or manage) the record it belongs to. */
  private async owned(ctx: RequestContext, trx: TenantTrx, id: string, need: 'view' | 'manage') {
    const d = await trx
      .selectFrom('app.document')
      .selectAll()
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!d) throw notFound('Document');
    if (d.student_id)
      await this.people.student(
        ctx,
        trx,
        d.student_id,
        need === 'view' ? 'students.view' : 'students.manage',
      );
    else await this.staff(ctx, trx, d.staff_id!, need === 'view' ? 'staff.view' : 'staff.manage');
    return d;
  }
}
