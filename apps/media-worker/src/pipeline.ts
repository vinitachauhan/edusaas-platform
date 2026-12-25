import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline as pipe } from 'node:stream/promises';
import { sql, type Kysely } from 'kysely';
import { type RegionDatabase, withTenant } from '@edusaas/db';
import {
  DEFAULT_QC,
  type EncodeProfile,
  encodedName,
  qcDecision,
  type QcThresholds,
  targetFps,
  type TrackSpec,
} from '@edusaas/media';
import type { ObjectStorage } from '@edusaas/storage';
import { codecLabel, type Transcoder } from './transcoder';

export interface PipelineOptions {
  db: Kysely<RegionDatabase>;
  storage: ObjectStorage;
  transcoder: Transcoder;
  profile: EncodeProfile;
  qc?: QcThresholds;
  workDir: string;
  workerId: string;
  maxAttempts?: number;
  /** A claim older than this is taken over (a worker died mid-track). */
  staleMinutes?: number;
  logger?: { log(m: string): void; warn(m: string): void; error(m: string): void };
}

interface Claimed {
  id: string;
  session_id: string;
  kind: 'board' | 'camera' | 'audio';
  source: 'screen' | 'whiteboard' | 'board_camera' | 'camera' | 'microphone';
  raw_key: string;
  raw_duration_ms: number | null;
  attempts: number;
}

export interface RunStats {
  processed: number;
  ready: number;
  qcFailed: number;
  errors: number;
  rawDeleted: number;
}

const CONTENT: Record<string, string> = {
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mpd': 'application/dash+xml',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4',
  '.webm': 'audio/webm',
};

export const encodedPrefix = (tenantId: string, sessionId: string, trackId: string) =>
  `media/${tenantId}/${sessionId}/${trackId}/`;

/**
 * The recording pipeline (ADR 0012 §5): claim a raw track, encode it, check it,
 * package it, and only then delete the raw file. A QC failure keeps the raw file;
 * the database refuses to record a raw deletion before QC passes.
 */
export class MediaPipeline {
  private readonly qc: QcThresholds;
  private readonly maxAttempts: number;
  private readonly staleMinutes: number;
  private readonly log: NonNullable<PipelineOptions['logger']>;

  constructor(private readonly o: PipelineOptions) {
    this.qc = o.qc ?? DEFAULT_QC;
    this.maxAttempts = o.maxAttempts ?? 3;
    this.staleMinutes = o.staleMinutes ?? 60;
    this.log = o.logger ?? { log: () => undefined, warn: console.warn, error: console.error };
  }

  private tx<T>(tenantId: string, fn: Parameters<typeof withTenant<RegionDatabase, T>>[2]) {
    return withTenant(this.o.db, { tenantId, actorType: 'system' }, fn);
  }

  /** One pass over every organisation with work. */
  async runOnce(limitPerTenant = 20): Promise<RunStats> {
    const stats: RunStats = { processed: 0, ready: 0, qcFailed: 0, errors: 0, rawDeleted: 0 };
    const tenants = await sql<{
      tenant_id: string;
    }>`select tenant_id from app.media_work_tenants()`.execute(this.o.db);
    for (const { tenant_id } of tenants.rows) {
      stats.rawDeleted += await this.cleanOrphans(tenant_id);
      for (let i = 0; i < limitPerTenant; i++) {
        const track = await this.claim(tenant_id);
        if (!track) break;
        stats.processed++;
        const r = await this.process(tenant_id, track);
        if (r === 'ready') {
          stats.ready++;
          stats.rawDeleted++;
        } else if (r === 'qc_failed') stats.qcFailed++;
        else stats.errors++;
      }
    }
    return stats;
  }

  /** Takes the oldest raw track (or a stale claim) for this worker. */
  async claim(tenantId: string): Promise<Claimed | null> {
    return this.tx(tenantId, async (trx) => {
      const stale = new Date(Date.now() - this.staleMinutes * 60_000);
      const t = await trx
        .selectFrom('app.media_track')
        .select(['id', 'session_id', 'kind', 'source', 'raw_key', 'raw_duration_ms', 'attempts'])
        .where((eb) =>
          eb.or([
            eb('status', '=', 'raw_ready'),
            eb.and([
              eb('status', 'in', ['encoding', 'qc', 'packaging']),
              eb('claimed_at', '<', stale),
            ]),
          ]),
        )
        .where('raw_key', 'is not', null)
        .where('raw_deleted_at', 'is', null)
        .orderBy('updated_at')
        .limit(1)
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!t) return null;
      if (t.attempts >= this.maxAttempts) {
        await trx
          .updateTable('app.media_track')
          .set({
            status: 'failed',
            error: `Gave up after ${t.attempts} attempts`,
            updated_at: new Date(),
          })
          .where('id', '=', t.id)
          .execute();
        return this.claim(tenantId);
      }
      await trx
        .updateTable('app.media_track')
        .set({
          status: 'encoding',
          claimed_at: new Date(),
          claimed_by: this.o.workerId,
          attempts: t.attempts + 1,
          updated_at: new Date(),
        })
        .where('id', '=', t.id)
        .execute();
      return { ...t, raw_key: t.raw_key!, attempts: t.attempts + 1 };
    });
  }

  private async setStatus(tenantId: string, id: string, status: 'qc' | 'packaging') {
    await this.tx(tenantId, (trx) =>
      trx
        .updateTable('app.media_track')
        .set({ status, claimed_at: new Date(), updated_at: new Date() })
        .where('id', '=', id)
        .execute(),
    );
  }

  async process(tenantId: string, t: Claimed): Promise<'ready' | 'qc_failed' | 'error'> {
    await mkdir(this.o.workDir, { recursive: true });
    const dir = await mkdtemp(path.join(this.o.workDir, `${t.id.slice(0, 8)}-`));
    const spec: TrackSpec = {
      kind: t.kind,
      source: t.source === 'microphone' || t.source === 'camera' ? null : t.source,
    };
    try {
      // 1. Raw file from storage.
      const raw = path.join(dir, `raw${path.extname(t.raw_key) || '.bin'}`);
      await pipe(await this.o.storage.get(t.raw_key), createWriteStream(raw));
      const rawMs = await this.o.transcoder.durationMs(raw, t.raw_duration_ms);

      // 2. Encode.
      const encoded = path.join(dir, encodedName(spec));
      await this.o.transcoder.encode(raw, encoded, spec, this.o.profile);

      // 3. QC. A check that throws counts as missing, which fails.
      await this.setStatus(tenantId, t.id, 'qc');
      const tc = this.o.transcoder;
      const decodeOk = await tc.decodes(encoded).catch(() => false);
      const encodedMs = await tc.durationMs(encoded).catch(() => 0);
      let vmaf: { mean: number; p5: number } | null = null;
      let sharp: number[] | null = null;
      if (t.kind !== 'audio')
        vmaf = await tc.vmaf(encoded, raw, targetFps(spec), dir).catch((e: Error) => {
          this.log.warn(`VMAF failed for ${t.id}: ${e.message}`);
          return null;
        });
      if (t.kind === 'board')
        sharp = await tc.sharpness(raw, encoded).catch((e: Error) => {
          this.log.warn(`Sharpness failed for ${t.id}: ${e.message}`);
          return null;
        });
      const qc = qcDecision(
        t.kind,
        {
          rawDurationMs: rawMs,
          encodedDurationMs: encodedMs,
          decodeOk,
          vmafMean: vmaf?.mean ?? null,
          vmafP5: vmaf?.p5 ?? null,
          sharpnessRatios: sharp,
        },
        this.qc,
      );
      if (!qc.passed) {
        await this.tx(tenantId, (trx) =>
          trx
            .updateTable('app.media_track')
            .set({
              status: 'qc_failed',
              qc_status: 'failed',
              qc_reasons: qc.reasons,
              qc_vmaf: qc.vmaf,
              qc_sharpness: qc.sharpness,
              raw_duration_ms: rawMs,
              claimed_at: null,
              claimed_by: null,
              updated_at: new Date(),
            })
            .where('id', '=', t.id)
            .execute(),
        );
        this.log.warn(`QC failed for ${t.id}: ${qc.reasons.join(', ')} (raw kept)`);
        return 'qc_failed';
      }
      await this.tx(tenantId, (trx) =>
        trx
          .updateTable('app.media_track')
          .set({
            status: 'packaging',
            qc_status: 'passed',
            qc_reasons: [],
            qc_vmaf: qc.vmaf,
            qc_sharpness: qc.sharpness,
            claimed_at: new Date(),
            updated_at: new Date(),
          })
          .where('id', '=', t.id)
          .execute(),
      );

      // 4. Package and upload: the encoded file and its segments, under the track's folder.
      const out = path.join(dir, 'pkg');
      await this.o.transcoder.package(encoded, out);
      const prefix = encodedPrefix(tenantId, t.session_id, t.id);
      let bytes = 0;
      const files = [{ file: encoded, name: path.basename(encoded) }];
      for (const f of await readdir(out)) files.push({ file: path.join(out, f), name: f });
      for (const f of files) {
        await this.o.storage.put(`${prefix}${f.name}`, createReadStream(f.file), {
          contentType: CONTENT[path.extname(f.name)] ?? 'application/octet-stream',
        });
        bytes += (await stat(f.file)).size;
      }
      await this.tx(tenantId, (trx) =>
        trx
          .updateTable('app.media_track')
          .set({
            status: 'ready',
            encoded_key: prefix,
            encoded_bytes: bytes,
            encoded_duration_ms: encodedMs,
            raw_duration_ms: rawMs,
            codec: codecLabel(spec, this.o.profile),
            claimed_at: null,
            claimed_by: null,
            error: null,
            updated_at: new Date(),
          })
          .where('id', '=', t.id)
          .execute(),
      );

      // 5. Only now the raw file: record the deletion (the database checks QC passed), then delete.
      await this.deleteRaw(tenantId, t.id);
      this.log.log(`Track ${t.id} ready (${bytes} bytes, ${codecLabel(spec, this.o.profile)})`);
      return 'ready';
    } catch (e) {
      const msg = (e as Error).message.slice(0, 900);
      this.log.error(`Track ${t.id} failed: ${msg}`);
      await this.tx(tenantId, (trx) =>
        trx
          .updateTable('app.media_track')
          .set({
            status: t.attempts >= this.maxAttempts ? 'failed' : 'raw_ready',
            error: msg,
            claimed_at: null,
            claimed_by: null,
            updated_at: new Date(),
          })
          .where('id', '=', t.id)
          .where('raw_deleted_at', 'is', null)
          .execute(),
      ).catch(() => undefined);
      return 'error';
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Marks the raw file deleted (refused by the database unless QC passed), then deletes it. */
  async deleteRaw(tenantId: string, trackId: string) {
    const key = await this.tx(tenantId, async (trx) => {
      const r = await trx
        .updateTable('app.media_track')
        .set({ raw_deleted_at: new Date(), updated_at: new Date() })
        .where('id', '=', trackId)
        .where('raw_deleted_at', 'is', null)
        .returning('raw_key')
        .executeTakeFirst();
      return r?.raw_key ?? null;
    });
    if (!key) return;
    await this.o.storage.delete(key);
    await this.tx(tenantId, (trx) =>
      trx.updateTable('app.media_track').set({ raw_key: null }).where('id', '=', trackId).execute(),
    );
  }

  /** Raw files recorded as deleted whose object may still be there (a crash in between). */
  async cleanOrphans(tenantId: string): Promise<number> {
    const rows = await this.tx(tenantId, (trx) =>
      trx
        .selectFrom('app.media_track')
        .select(['id', 'raw_key'])
        .where('raw_deleted_at', 'is not', null)
        .where('raw_key', 'is not', null)
        .execute(),
    );
    for (const r of rows) {
      await this.o.storage.delete(r.raw_key!);
      await this.tx(tenantId, (trx) =>
        trx.updateTable('app.media_track').set({ raw_key: null }).where('id', '=', r.id).execute(),
      );
    }
    return rows.length;
  }
}
