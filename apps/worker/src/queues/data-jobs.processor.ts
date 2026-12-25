import { Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { type Job } from 'bullmq';
import { DataJobRunner, type FinishedJob } from '@edusaas/data-jobs';
import { createDb, type RegionDatabase } from '@edusaas/db';
import { createStorage } from '@edusaas/storage';
import { WORKER_ENV, type WorkerEnv } from '../env';
import { QUEUES } from './queue-names';
import { payrollProviderFrom } from '@edusaas/payroll';

const INTERNAL_TOKEN_HEADER = 'x-internal-token';

/** One runner per worker process, on the region database with the application role. */
@Injectable()
export class DataJobRunnerHost implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger('DataJobs');
  private readonly db;
  readonly runner: DataJobRunner;
  private timer: NodeJS.Timeout | null = null;

  constructor(@Inject(WORKER_ENV) private readonly env: WorkerEnv) {
    this.db = createDb<RegionDatabase>({
      connectionString: env.DATABASE_URL!,
      applicationName: `edusaas-worker-${env.REGION}`,
      datesAsText: true,
    });
    this.runner = new DataJobRunner({
      db: this.db,
      storage: createStorage({
        ...env,
        STORAGE_PUBLIC_URL: env.STORAGE_PUBLIC_URL ?? 'http://localhost:4000',
      }),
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

  onApplicationBootstrap() {
    if (this.env.DATA_JOB_SWEEP_SECONDS > 0) {
      this.timer = setInterval(() => void this.sweep(), this.env.DATA_JOB_SWEEP_SECONDS * 1000);
      this.timer.unref();
    }
  }

  async onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
    await this.db.destroy();
  }

  private async sweep() {
    try {
      const ran = await this.runner.runPending();
      const expired = await this.runner.sweepExpired();
      if (ran || expired)
        this.logger.log(`Sweep: ${ran} job(s) run, ${expired} expired file(s) removed`);
    } catch (e) {
      this.logger.error(`Sweep failed: ${(e as Error).message}`);
    }
  }

  private async report(j: FinishedJob) {
    if (!j.controlRequestId) return;
    if (!this.env.CONTROL_PLANE_URL || !this.env.CONTROL_PLANE_SERVICE_TOKEN) {
      this.logger.warn(`Job ${j.id} finished; no control plane configured (it will reconcile)`);
      return;
    }
    const res = await fetch(
      new URL(
        `/internal/v1/support/tenants/${j.tenantId}/data-requests/${j.controlRequestId}/job`,
        this.env.CONTROL_PLANE_URL,
      ),
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [INTERNAL_TOKEN_HEADER]: this.env.CONTROL_PLANE_SERVICE_TOKEN,
        },
        body: JSON.stringify({
          jobId: j.id,
          status: j.status,
          file: j.file,
          error: j.error,
          result: j.result,
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!res.ok) throw new Error(`Control plane answered ${res.status}`);
  }
}

/** The regional API queues `{tenantId, jobId}` after commit; the row says what to do. */
@Processor(QUEUES.dataJobs, { concurrency: 2 })
export class DataJobsProcessor extends WorkerHost {
  constructor(private readonly host: DataJobRunnerHost) {
    super();
  }

  async process(job: Job<{ tenantId: string; jobId: string }>) {
    return { outcome: await this.host.runner.run(job.data.tenantId, job.data.jobId) };
  }
}
