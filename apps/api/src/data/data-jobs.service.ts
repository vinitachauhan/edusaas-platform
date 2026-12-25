import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { Queue } from 'bullmq';
import { DATA_JOBS_QUEUE, DataJobRunner, type FinishedJob } from '@edusaas/data-jobs';
import type { DataJobKind } from '@edusaas/db';
import { conflict, notFound } from '../common/errors';
import { API_ENV, type ApiEnv } from '../env';
import { CONTROL_PLANE, type ControlPlaneClient } from '../infra/control-plane.client';
import { type ObjectStorage, STORAGE } from '../infra/storage';
import type { TenantTrx } from '../tenancy/tenant-db.service';
import { TenantPools } from '../tenancy/tenant-pools.service';
import { payrollProviderFrom } from '@edusaas/payroll';

/** Signed download links last 15 minutes (ADR 0006 §10). */
export const DOWNLOAD_TTL_SECONDS = 15 * 60;

export interface NewJob {
  kind: DataJobKind;
  params?: Record<string, unknown>;
  requestedByUserId?: string | null;
  controlRequestId?: string | null;
  privacyRequestId?: string | null;
}

/**
 * Data jobs in the region (ADR 0006 §11). The row is written in the caller's transaction;
 * after commit `wake` either queues it for the worker (Redis) or runs it in this process
 * (local machines and the integration tests). A sweep picks up anything missed.
 */
@Injectable()
export class DataJobsService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('DataJobs');
  /** The shared database's runner. */
  readonly runner: DataJobRunner;
  /** One runner per database (ADR 0015 section 2): key null is the shared database. */
  private readonly runners = new Map<string | null, DataJobRunner>();
  /** One queue per database, so each database's worker takes only its own jobs. */
  private readonly queues = new Map<string | null, Queue>();
  private timer: NodeJS.Timeout | null = null;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    @Inject(TenantPools) private readonly pools: TenantPools,
    @Inject(API_ENV) private readonly env: ApiEnv,
    @Inject(STORAGE) private readonly storage: ObjectStorage,
    @Inject(CONTROL_PLANE) private readonly controlPlane: ControlPlaneClient,
  ) {
    for (const p of pools.all()) this.runners.set(p.key, this.newRunner(p.app, storage));
    this.runner = this.runners.get(null)!;
  }

  private newRunner(db: TenantPools['shared']['app'], storage: ObjectStorage) {
    const env = this.env;
    return new DataJobRunner({
      db,
      storage,
      exportRetentionDays: env.EXPORT_RETENTION_DAYS,
      payrollProvider: payrollProviderFrom(env.PAYROLL_PROVIDER),
      onFinished: (j) => this.report(j),
      logger: {
        log: (m) => this.logger.log(m),
        warn: (m) => this.logger.warn(m),
        error: (m) => this.logger.error(m),
      },
    });
  }

  /** The queue name for a database: data-jobs, or data-jobs-<key> for a dedicated one. */
  static queueName(key: string | null) {
    return key ? `${DATA_JOBS_QUEUE}-${key}` : DATA_JOBS_QUEUE;
  }

  onApplicationBootstrap() {
    if (this.env.REDIS_URL) {
      for (const key of this.runners.keys())
        this.queues.set(
          key,
          new Queue(DataJobsService.queueName(key), { connection: { url: this.env.REDIS_URL } }),
        );
      return;
    }
    if (this.env.DATA_JOB_SWEEP_SECONDS > 0) {
      this.logger.log('REDIS_URL not set: data jobs run in this process');
      this.timer = setInterval(() => void this.sweep(), this.env.DATA_JOB_SWEEP_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.inFlight]);
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
  }

  /** Runs pending jobs and removes expired files (no-Redis mode, and tests). */
  async sweep(): Promise<{ ran: number; expired: number }> {
    try {
      let ran = 0;
      let expired = 0;
      for (const runner of this.runners.values()) {
        ran += await runner.runPending();
        expired += await runner.sweepExpired();
      }
      return { ran, expired };
    } catch (e) {
      this.logger.error(`Data-job sweep failed: ${(e as Error).message}`);
      return { ran: 0, expired: 0 };
    }
  }

  /** Waits for in-process jobs started by `wake` (tests). */
  async idle(): Promise<void> {
    while (this.inFlight.size) await Promise.allSettled([...this.inFlight]);
  }

  async create(trx: TenantTrx, tenantId: string, j: NewJob) {
    return trx
      .insertInto('app.data_job')
      .values({
        tenant_id: tenantId,
        kind: j.kind,
        params: JSON.stringify(j.params ?? {}) as never,
        requested_by_user_id: j.requestedByUserId ?? null,
        control_request_id: j.controlRequestId ?? null,
        privacy_request_id: j.privacyRequestId ?? null,
        run_after: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /** Call after the transaction that created the job has committed. */
  wake(tenantId: string, jobId: string) {
    const p = this.pools
      .route(tenantId)
      .then((route) => this.dispatch(route.databaseKey, tenantId, jobId))
      .catch((e: Error) => this.logger.error(`Data job ${jobId} crashed: ${e.message}`))
      .finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  private async dispatch(key: string | null, tenantId: string, jobId: string) {
    const queue = this.queues.get(key);
    if (this.queues.size) {
      if (!queue) throw new Error(`No queue for database ${key}`);
      void queue
        .add('run', { tenantId, jobId }, { jobId, removeOnComplete: 1000, removeOnFail: 1000 })
        .catch((e: Error) =>
          this.logger.error(`Queueing ${jobId} failed (the sweeper will retry): ${e.message}`),
        );
      return;
    }
    const runner = this.runners.get(key);
    if (!runner) throw new Error(`No runner for database ${key}`);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await runner.run(tenantId, jobId);
  }

  async get(trx: TenantTrx, jobId: string) {
    const j = await trx
      .selectFrom('app.data_job')
      .selectAll()
      .where('id', '=', jobId)
      .executeTakeFirst();
    if (!j) throw notFound('Job');
    return j;
  }

  /** A 15-minute download link for a finished export. */
  async downloadUrl(trx: TenantTrx, jobId: string, filename: string) {
    const j = await this.get(trx, jobId);
    if (j.status !== 'succeeded' || !j.file_key)
      throw conflict('not_ready', 'This export is not ready');
    if (j.file_deleted_at || (j.file_expires_at && j.file_expires_at <= new Date()))
      throw conflict('expired', 'This export has expired. Request a new one.');
    const url = await this.storage.signedUrl(j.file_key, {
      expiresInSeconds: DOWNLOAD_TTL_SECONDS,
      filename,
    });
    return {
      url,
      expiresAt: new Date(Date.now() + DOWNLOAD_TTL_SECONDS * 1000).toISOString(),
      job: j,
    };
  }

  /** Tells the control plane about a job it asked for (tenant exports and deletions). */
  private async report(j: FinishedJob) {
    if (!j.controlRequestId) return;
    await this.controlPlane.support(
      j.tenantId,
      'POST',
      `/data-requests/${j.controlRequestId}/job`,
      {
        jobId: j.id,
        status: j.status,
        file: j.file,
        error: j.error,
        result: j.result,
      },
    );
  }
}
