import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import {
  average,
  daysLeft,
  encodedName,
  JOIN_TARGET_MS,
  percentile,
  storagePerHour,
  type StorageRow,
} from '@edusaas/media';
import { AuditService } from '../audit/audit.service';
import { AuthorizationService } from '../authz/authorization.service';
import { storageUsedBytes } from '../billing/plan-limits';
import { conflict, forbidden, notFound } from '../common/errors';
import { requireMember, requireTenant, type RequestContext } from '../common/request-context';
import { API_ENV, type ApiEnv } from '../env';
import { publicApiUrl } from '../fees/simulated-gateway';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import { PeopleService } from '../people/people.service';
import { TenantDb, type TenantTrx } from '../tenancy/tenant-db.service';
import { MANAGE, LiveService, type SessionRow, WATCH } from './live.service';
import { mediaSecret, signMediaToken } from './media-links';

const DOWNLOAD_SECONDS = 10 * 60;

/** Track states as the player and the recordings list show them. */
const PROCESSING = new Set(['recording', 'raw_ready', 'encoding', 'qc', 'packaging']);

/**
 * Recordings (ADR 0012 §6–8, §10): the list with retention dates, playback links,
 * downloads before deletion, quality summaries and the storage report.
 */
@Injectable()
export class RecordingsService {
  private readonly secret: Buffer;

  constructor(
    private readonly db: TenantDb,
    private readonly authz: AuthorizationService,
    private readonly audit: AuditService,
    private readonly people: PeopleService,
    private readonly live: LiveService,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(API_ENV) private readonly env: ApiEnv,
  ) {
    this.secret = mediaSecret(env);
  }

  /** Hosts of the class, and live class managers of its branch. */
  private async mayManage(ctx: RequestContext, trx: TenantTrx, s: SessionRow) {
    if (this.authz.can(ctx, MANAGE, { branchId: s.branch_id })) return true;
    const tree = await this.people.tree(ctx, trx);
    return this.live.mayHost(ctx, trx, tree, s);
  }

  async list(ctx: RequestContext, groupId: string | null) {
    this.authz.checkEntitlement(requireTenant(ctx), WATCH);
    return this.db.run(ctx, async (trx) => {
      const tree = await this.people.tree(ctx, trx);
      let q = trx
        .selectFrom('app.live_session as s')
        .leftJoin('app.subject as sub', 'sub.id', 's.subject_id')
        .selectAll('s')
        .select('sub.name as subject_name')
        .where('s.recording', '=', true)
        .where('s.status', '=', 'ended');
      if (groupId) q = q.where('s.group_id', '=', groupId);
      const rows = await q.orderBy('s.started_at', 'desc').limit(300).execute();
      const tracks = rows.length
        ? await trx
            .selectFrom('app.media_track')
            .select(['session_id', 'status'])
            .where(
              'session_id',
              'in',
              rows.map((r) => r.id),
            )
            .execute()
        : [];
      const now = new Date();
      const out = [];
      for (const r of rows) {
        const s = r as unknown as SessionRow;
        const ok = await this.live.viewable(ctx, trx, s.id).then(
          () => true,
          () => false,
        );
        if (!ok) continue;
        const mine = tracks.filter((t) => t.session_id === s.id);
        out.push({
          ...this.live.view(s, tree, r.subject_name),
          state: s.media_deleted_at
            ? 'deleted'
            : mine.some((t) => PROCESSING.has(t.status))
              ? 'processing'
              : mine.some((t) => t.status === 'qc_failed' || t.status === 'failed')
                ? 'attention'
                : mine.length
                  ? 'ready'
                  : 'no_media',
          daysLeft: s.delete_at && !s.media_deleted_at ? daysLeft(s.delete_at, now) : null,
          tier: s.tier,
        });
      }
      return { recordings: out.slice(0, 200) };
    });
  }

  /** Everything the player needs: track segments on the class timeline, with links. */
  async playback(ctx: RequestContext, sessionId: string) {
    const r = await this.db.run(ctx, async (trx) => {
      const s = await this.live.viewable(ctx, trx, sessionId);
      const tree = await this.people.tree(ctx, trx);
      const subject = s.subject_id
        ? await trx
            .selectFrom('app.subject')
            .select('name')
            .where('id', '=', s.subject_id)
            .executeTakeFirst()
        : null;
      const tracks = await trx
        .selectFrom('app.media_track')
        .selectAll()
        .where('session_id', '=', s.id)
        .orderBy('offset_ms')
        .execute();
      const manage = await this.mayManage(ctx, trx, s);
      await this.audit.record(trx, ctx, 'recording.played', { type: 'live_session', id: s.id });
      return { s, tree, subject: subject?.name ?? null, tracks, manage };
    });
    const base = publicApiUrl(this.env);
    const segments = r.tracks
      .filter((t) => t.status === 'ready' && t.encoded_key)
      .map((t) => {
        const token = signMediaToken(this.secret, t.encoded_key!);
        return {
          id: t.id,
          kind: t.kind,
          source: t.source,
          offsetMs: t.offset_ms,
          durationMs: t.encoded_duration_ms ?? t.raw_duration_ms ?? 0,
          codec: t.codec,
          hls: `${base}/v1/live-media/${token}/master.m3u8`,
          dash: `${base}/v1/live-media/${token}/manifest.mpd`,
        };
      });
    return {
      session: this.live.view(r.s, r.tree, r.subject),
      canManage: r.manage,
      segments,
      tracks: r.tracks.map((t) => ({
        id: t.id,
        kind: t.kind,
        source: t.source,
        status: t.status,
        qcStatus: t.qc_status,
        qcReasons: t.qc_reasons,
        encodedBytes: t.encoded_bytes === null ? null : Number(t.encoded_bytes),
        ...(r.manage
          ? {
              rawBytes: t.raw_bytes === null ? null : Number(t.raw_bytes),
              rawDeleted: !!t.raw_deleted_at,
              vmaf: t.qc_vmaf,
              sharpness: t.qc_sharpness,
              error: t.error,
            }
          : {}),
      })),
      daysLeft: r.s.delete_at && !r.s.media_deleted_at ? daysLeft(r.s.delete_at, new Date()) : null,
    };
  }

  /** A short link to a track's encoded file, so a tenant can keep it before deletion. */
  async download(ctx: RequestContext, sessionId: string, trackId: string) {
    const t = await this.db.run(ctx, async (trx) => {
      const s = await this.live.session(trx, sessionId);
      if (!(await this.mayManage(ctx, trx, s))) throw forbidden();
      const t = await trx
        .selectFrom('app.media_track')
        .selectAll()
        .where('id', '=', trackId)
        .where('session_id', '=', s.id)
        .executeTakeFirst();
      if (!t || t.status !== 'ready' || !t.encoded_key) throw notFound('Recorded track');
      await this.audit.record(trx, ctx, 'recording.downloaded', { type: 'media_track', id: t.id });
      return { t, date: s.on_date };
    });
    const name = encodedName({ kind: t.t.kind });
    const url = await this.storage.signedUrl(`${t.t.encoded_key}${name}`, {
      expiresInSeconds: DOWNLOAD_SECONDS,
      filename: `class-${t.date}-${t.t.kind}.${name.split('.').pop()}`,
    });
    return { url, expiresAt: new Date(Date.now() + DOWNLOAD_SECONDS * 1000).toISOString() };
  }

  /** Board events and chat as one JSON document (kept by the tenant before deletion). */
  async exportData(ctx: RequestContext, sessionId: string) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.live.session(trx, sessionId);
      if (!(await this.mayManage(ctx, trx, s))) throw forbidden();
      const board = await trx
        .selectFrom('app.board_event')
        .select('data')
        .where('session_id', '=', s.id)
        .orderBy('seq')
        .execute();
      const chat = await trx
        .selectFrom('app.live_chat')
        .select(['author_name', 'body', 't_ms', 'sent_at'])
        .where('session_id', '=', s.id)
        .orderBy('sent_at')
        .execute();
      await this.audit.record(trx, ctx, 'recording.exported', { type: 'live_session', id: s.id });
      return {
        session: { id: s.id, date: s.on_date, startedAt: s.started_at, endedAt: s.ended_at },
        board: board.map((b) => b.data),
        chat: chat.map((c) => ({
          author: c.author_name,
          body: c.body,
          t: c.t_ms,
          sentAt: c.sent_at,
        })),
      };
    });
  }

  /** Sends a failed track back for another encode (the raw file is still there). */
  async retry(ctx: RequestContext, sessionId: string, trackId: string) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.live.session(trx, sessionId);
      if (!this.authz.can(ctx, MANAGE, { branchId: s.branch_id })) throw forbidden();
      const t = await trx
        .updateTable('app.media_track')
        .set({
          status: 'raw_ready',
          qc_status: 'pending',
          qc_reasons: [],
          attempts: 0,
          error: null,
          alerted_at: null,
          claimed_at: null,
          claimed_by: null,
          updated_at: new Date(),
        })
        .where('id', '=', trackId)
        .where('session_id', '=', s.id)
        .where('status', 'in', ['qc_failed', 'failed'])
        .where('raw_key', 'is not', null)
        .where('raw_deleted_at', 'is', null)
        .returning('id')
        .executeTakeFirst();
      if (!t)
        throw conflict('not_retryable', 'Only a failed track with its raw file can be retried');
      await this.audit.record(trx, ctx, 'recording.retried', { type: 'media_track', id: t.id });
      return { status: 'raw_ready' };
    });
  }

  // ------------------------------------------------------------------ quality

  private summarise(
    rows: {
      join_ms: number | null;
      packet_loss_pct: number | null;
      bitrate_kbps: number | null;
      rtt_ms: number | null;
    }[],
  ) {
    const joins = rows.map((r) => r.join_ms).filter((v): v is number => v !== null);
    const loss = rows.map((r) => r.packet_loss_pct).filter((v): v is number => v !== null);
    const bitrate = rows.map((r) => r.bitrate_kbps).filter((v): v is number => v !== null);
    const rtt = rows.map((r) => r.rtt_ms).filter((v): v is number => v !== null);
    const p95 = percentile(joins, 95);
    return {
      samples: rows.length,
      joins: joins.length,
      joinMsP50: percentile(joins, 50),
      joinMsP95: p95,
      joinTargetMs: JOIN_TARGET_MS,
      joinWithinTarget: p95 === null ? null : p95 < JOIN_TARGET_MS,
      packetLossAvg: average(loss),
      packetLossP95: percentile(loss, 95),
      bitrateKbpsAvg: average(bitrate),
      rttMsP95: percentile(rtt, 95),
    };
  }

  async sessionQuality(ctx: RequestContext, sessionId: string) {
    return this.db.run(ctx, async (trx) => {
      const s = await this.live.session(trx, sessionId);
      if (!(await this.mayManage(ctx, trx, s))) throw forbidden();
      const rows = await trx
        .selectFrom('app.live_quality')
        .select(['join_ms', 'packet_loss_pct', 'bitrate_kbps', 'rtt_ms'])
        .where('session_id', '=', s.id)
        .execute();
      const attendees = await trx
        .selectFrom('app.live_presence')
        .select(({ fn }) => fn.count<string>('membership_id').distinct().as('n'))
        .where('session_id', '=', s.id)
        .executeTakeFirstOrThrow();
      return { ...this.summarise(rows), participants: Number(attendees.n) };
    });
  }

  async tenantQuality(ctx: RequestContext, days: number) {
    if (!this.authz.holdsAnywhere(ctx, MANAGE)) throw forbidden();
    return this.db.run(ctx, async (trx) => {
      const rows = await trx
        .selectFrom('app.live_quality')
        .select(['join_ms', 'packet_loss_pct', 'bitrate_kbps', 'rtt_ms'])
        .where('at', '>=', new Date(Date.now() - days * 86_400_000))
        .execute();
      const classes = await trx
        .selectFrom('app.live_session')
        .select(({ fn }) => fn.countAll<string>().as('n'))
        .where('started_at', '>=', new Date(Date.now() - days * 86_400_000))
        .executeTakeFirstOrThrow();
      return { days, classes: Number(classes.n), ...this.summarise(rows) };
    });
  }

  /** A quality sample from a participant's browser (ADR 0012 §10). */
  async report(
    ctx: RequestContext,
    sessionId: string,
    q: {
      joinMs?: number | null;
      packetLossPct?: number | null;
      bitrateKbps?: number | null;
      rttMs?: number | null;
      jitterMs?: number | null;
    },
  ) {
    await this.db.run(ctx, async (trx) => {
      const s = await this.live.session(trx, sessionId);
      const tree = await this.people.tree(ctx, trx);
      if (!(await this.live.roleIn(ctx, trx, tree, s))) throw forbidden();
      await trx
        .insertInto('app.live_quality')
        .values({
          tenant_id: s.tenant_id,
          session_id: s.id,
          membership_id: requireMember(ctx).membershipId,
          join_ms: q.joinMs ?? null,
          packet_loss_pct: q.packetLossPct ?? null,
          bitrate_kbps: q.bitrateKbps ?? null,
          rtt_ms: q.rttMs ?? null,
          jitter_ms: q.jitterMs ?? null,
        })
        .execute();
    });
  }

  // ------------------------------------------------------------------ storage

  /** Used storage against the plan, and measured storage per lecture hour against the target. */
  async storageReport(ctx: RequestContext) {
    if (!this.authz.holdsAnywhere(ctx, MANAGE)) throw forbidden();
    const tenant = requireTenant(ctx);
    return this.db.run(ctx, async (trx) => {
      const used = await storageUsedBytes(trx);
      const media = await trx
        .selectFrom('app.media_track')
        .select(({ fn }) => [
          fn
            .coalesce(
              fn.sum<string>('raw_bytes').filterWhere('raw_deleted_at', 'is', null),
              sql<string>`0`,
            )
            .as('raw'),
          fn.coalesce(fn.sum<string>('encoded_bytes'), sql<string>`0`).as('encoded'),
        ])
        .where('status', '<>', 'deleted')
        .executeTakeFirstOrThrow();
      // Only fully processed classes count: every track ready, none still raw.
      const ready = await sql<{ kind: string; bytes: string }>`
        select m.kind, sum(m.encoded_bytes) bytes
        from app.media_track m
        where m.status = 'ready'
          and not exists (select 1 from app.media_track o
                          where o.session_id = m.session_id and o.status not in ('ready', 'deleted'))
        group by m.kind`.execute(trx);
      const board = await sql<{ bytes: string; hours: string }>`
        select coalesce(sum(b.bytes), 0) bytes,
               coalesce((select sum(extract(epoch from (s.ended_at - s.started_at))) / 3600
                         from app.live_session s
                         where s.status = 'ended' and s.media_deleted_at is null
                           and exists (select 1 from app.media_track m where m.session_id = s.id and m.status = 'ready')
                           and not exists (select 1 from app.media_track o
                                           where o.session_id = s.id and o.status not in ('ready', 'deleted'))), 0) hours
        from app.board_event b
        join app.live_session s on s.id = b.session_id
        where exists (select 1 from app.media_track m where m.session_id = s.id and m.status = 'ready')
          and not exists (select 1 from app.media_track o
                          where o.session_id = s.id and o.status not in ('ready', 'deleted'))`.execute(
        trx,
      );
      const rows: StorageRow[] = ready.rows.map((r) => ({
        kind: r.kind as StorageRow['kind'],
        bytes: Number(r.bytes),
      }));
      rows.push({ kind: 'data', bytes: Number(board.rows[0]?.bytes ?? 0) });
      const gb = tenant.limits?.storage_gb ?? null;
      return {
        usedBytes: used,
        quotaBytes: gb === null ? null : gb * 1024 ** 3,
        media: { rawBytes: Number(media.raw), encodedBytes: Number(media.encoded) },
        perLectureHour: storagePerHour(rows, Number(board.rows[0]?.hours ?? 0)),
      };
    });
  }
}
