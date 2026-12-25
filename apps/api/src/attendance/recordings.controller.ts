import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { Request } from 'express';
import { z } from '@edusaas/config';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { RequirePermission } from '../authz/decorators';
import { assertStorageFor } from '../billing/plan-limits';
import { AppError, badRequest, forbidden, notFound } from '../common/errors';
import { Ctx, requireSession, requireTenant, type RequestContext } from '../common/request-context';
import { safeFileName } from '../common/upload';
import { parse, uuid } from '../common/validation';
import { API_ENV, type ApiEnv } from '../env';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { myStaffId } from '../timetable/timetable.service';
import { AttendanceService, type Register } from './attendance.service';

const UPLOAD = 'recordings.upload';
const LINK_SECONDS = 5 * 60;

export const recordingKey = (tenantId: string, id: string) => `files/${tenantId}/recordings/${id}`;

/** The media type from a file's first bytes: MP4/MOV/M4A, WebM/MKV, MP3, Ogg or WAV. */
export function sniffMedia(b: Buffer): string | null {
  const at = (from: number, to: number) => b.subarray(from, to).toString('latin1');
  if (at(4, 8) === 'ftyp') {
    const brand = at(8, 12);
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    if (brand === 'qt  ') return 'video/quicktime';
    return 'video/mp4';
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)
    return b.includes('webm', 0, 'latin1') ? 'video/webm' : 'video/x-matroska';
  if (at(0, 3) === 'ID3' || (b[0] === 0xff && b[1] !== undefined && (b[1] & 0xe0) === 0xe0))
    return 'audio/mpeg';
  if (at(0, 4) === 'OggS') return 'audio/ogg';
  if (at(0, 4) === 'RIFF' && at(8, 12) === 'WAVE') return 'audio/wav';
  return null;
}

/**
 * Class recordings on period registers (ADR 0008 §8): a link, or an upload streamed
 * to storage (never held in memory) and checked by its first bytes. Viewing hands out
 * a 5-minute link after a scope check.
 */
@Controller('v1')
export class RecordingsController {
  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly attendance: AttendanceService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {}

  @Get('attendance/sessions/:sessionId/recording')
  async get(@Param('sessionId') sessionId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, sessionId);
    const rec = await this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      const s = await trx
        .selectFrom('app.attendance_session')
        .select(['subject_id', 'group_id', 'recording_status'])
        .where('id', '=', id)
        .executeTakeFirst();
      if (!s) throw notFound('Register');
      const target = { ...tree.target(s.group_id), subjectId: s.subject_id };
      if (!this.authz.can(ctx, 'recordings.view', target)) {
        // Staff who can open the register may also play its recording.
        await this.attendance.sessionById(ctx, trx, tree, id, 'view');
      }
      const r = await trx
        .selectFrom('app.recording')
        .selectAll()
        .where('session_id', '=', id)
        .executeTakeFirst();
      if (r?.kind === 'upload')
        await this.audit.record(trx, ctx, 'recording.viewed', { type: 'recording', id: r.id });
      return { r, status: s.recording_status };
    });
    if (!rec.r) return { recordingStatus: rec.status, recording: null };
    const r = rec.r;
    const url =
      r.kind === 'link'
        ? r.url!
        : await this.storage.signedUrl(r.file_key!, {
            expiresInSeconds: LINK_SECONDS,
            filename: r.filename ?? 'recording',
          });
    return {
      recordingStatus: rec.status,
      recording: {
        id: r.id,
        kind: r.kind,
        url,
        filename: r.filename,
        contentType: r.content_type,
        sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes),
        createdAt: r.created_at,
        ...(r.kind === 'upload'
          ? { expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString() }
          : {}),
      },
    };
  }

  @Post('attendance/sessions/:sessionId/recording/link')
  @RequirePermission(UPLOAD)
  async link(
    @Param('sessionId') sessionId: string,
    @Body() body: unknown,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, sessionId);
    const b = parse(
      z.object({
        url: z
          .string()
          .trim()
          .url()
          .max(2000)
          .refine((u) => u.startsWith('https://'), 'Use an https:// link'),
      }),
      body,
    );
    const out = await this.db.run(ctx, async (trx) => {
      const { reg } = await this.allowed(ctx, trx, id);
      const old = await this.replace(trx, id);
      const row = await trx
        .insertInto('app.recording')
        .values({
          tenant_id: requireTenant(ctx).tenantId,
          session_id: id,
          kind: 'link',
          url: b.url,
          created_by_user_id: requireSession(ctx).userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await this.markReady(trx, id);
      await this.audit.record(
        trx,
        ctx,
        'recording.attached',
        { type: 'recording', id: row.id },
        { sessionId: id, kind: 'link', groupId: reg.groupId },
      );
      return { id: row.id, old };
    });
    if (out.old) await this.storage.delete(out.old).catch(() => undefined);
    return { id: out.id, kind: 'link' };
  }

  /** Raw file as the body, `X-File-Name` header; streamed to storage. */
  @Post('attendance/sessions/:sessionId/recording/upload')
  @RequirePermission(UPLOAD)
  async upload(
    @Param('sessionId') sessionId: string,
    @Req() req: Request,
    @Ctx() ctx: RequestContext,
  ) {
    const id = parse(uuid, sessionId);
    const tenantId = requireTenant(ctx).tenantId;
    const max = this.env.RECORDING_MAX_BYTES;
    const declared = Number(req.header('content-length') ?? 0);
    const tooLarge = () =>
      new AppError(413, 'too_large', `Recordings can be up to ${Math.round(max / 1024 ** 3)} GB`);
    if (declared > max) throw tooLarge();
    let name = 'recording';
    try {
      name = decodeURIComponent(req.header('x-file-name') ?? 'recording');
    } catch {
      /* keep the default */
    }
    name = safeFileName(name.slice(0, 200));

    // Checks first (scope, plan, storage), then the bytes.
    await this.db.run(ctx, async (trx) => {
      await this.allowed(ctx, trx, id);
      await assertStorageFor(trx, requireTenant(ctx), declared);
    });

    const it = (req as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
    const head: Buffer[] = [];
    let size = 0;
    while (size < 64) {
      const n = await it.next();
      if (n.done) break;
      head.push(n.value);
      size += n.value.length;
    }
    const first = Buffer.concat(head);
    if (!first.length) throw badRequest('empty_file', 'The file is empty');
    const type = sniffMedia(first);
    if (!type)
      throw badRequest(
        'unsupported_type',
        'Upload a video or audio file (MP4, MOV, WebM, MKV, MP3, M4A, Ogg or WAV)',
      );
    if (size > max) throw tooLarge();
    const body = Readable.from(
      (async function* () {
        yield first;
        for (;;) {
          const n = await it.next();
          if (n.done) return;
          size += n.value.length;
          if (size > max) throw tooLarge();
          yield n.value;
        }
      })(),
    );
    const objectId = crypto.randomUUID();
    const key = recordingKey(tenantId, objectId);
    try {
      await this.storage.put(key, body, { contentType: type });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
    let old: string | null;
    try {
      old = await this.db.run(ctx, async (trx) => {
        const { reg } = await this.allowed(ctx, trx, id);
        const previous = await this.replace(trx, id);
        await assertStorageFor(trx, requireTenant(ctx), size);
        await trx
          .insertInto('app.recording')
          .values({
            id: objectId,
            tenant_id: tenantId,
            session_id: id,
            kind: 'upload',
            file_key: key,
            filename: name,
            content_type: type,
            size_bytes: size,
            created_by_user_id: requireSession(ctx).userId,
          })
          .execute();
        await this.markReady(trx, id);
        await this.audit.record(
          trx,
          ctx,
          'recording.attached',
          { type: 'recording', id: objectId },
          { sessionId: id, kind: 'upload', sizeBytes: size, groupId: reg.groupId },
        );
        return previous;
      });
    } catch (e) {
      await this.storage.delete(key).catch(() => undefined);
      throw e;
    }
    if (old) await this.storage.delete(old).catch(() => undefined);
    return { id: objectId, kind: 'upload', sizeBytes: size, contentType: type };
  }

  @Delete('attendance/sessions/:sessionId/recording')
  @RequirePermission(UPLOAD)
  @HttpCode(204)
  async remove(@Param('sessionId') sessionId: string, @Ctx() ctx: RequestContext) {
    const id = parse(uuid, sessionId);
    const old = await this.db.run(ctx, async (trx) => {
      await this.allowed(ctx, trx, id);
      const r = await trx
        .selectFrom('app.recording')
        .select('id')
        .where('session_id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound('Recording');
      const key = await this.replace(trx, id);
      await trx
        .updateTable('app.attendance_session')
        .set({ recording_status: 'none' })
        .where('id', '=', id)
        .execute();
      await this.audit.record(trx, ctx, 'recording.removed', { type: 'recording', id: r.id });
      return key;
    });
    if (old) await this.storage.delete(old).catch(() => undefined);
  }

  /** Period registers only; the plan feature; recordings.upload over it, or its teacher. */
  private async allowed(
    ctx: RequestContext,
    trx: TenantTrx,
    sessionId: string,
  ): Promise<{ reg: Register }> {
    this.authz.requireFeature(ctx, 'class_recordings');
    const tree = await this.people.tree(ctx, trx);
    const { session, reg } = await this.attendance.sessionById(ctx, trx, tree, sessionId, 'view');
    if (session.kind !== 'period')
      throw badRequest('not_a_period', 'Recordings belong to period registers');
    const staffId = await myStaffId(trx, ctx);
    const teacher = !!staffId && staffId === reg.teacherStaffId;
    if (!this.authz.can(ctx, UPLOAD, reg.target) && !teacher) throw forbidden();
    return { reg };
  }

  /** Removes the session's current recording row; returns its stored file key, if any. */
  private async replace(trx: TenantTrx, sessionId: string): Promise<string | null> {
    const old = await trx
      .deleteFrom('app.recording')
      .where('session_id', '=', sessionId)
      .returning('file_key')
      .executeTakeFirst();
    return old?.file_key ?? null;
  }

  private async markReady(trx: TenantTrx, sessionId: string) {
    await trx
      .updateTable('app.attendance_session')
      .set({ recording_status: 'ready' })
      .where('id', '=', sessionId)
      .execute();
  }
}
