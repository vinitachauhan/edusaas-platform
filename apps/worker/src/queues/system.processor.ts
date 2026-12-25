import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { type Job } from 'bullmq';
import { QUEUES } from './queue-names';

/** Smoke-test processor: proves the worker is connected and consuming. */
@Processor(QUEUES.system)
export class SystemProcessor extends WorkerHost {
  private readonly logger = new Logger(SystemProcessor.name);

  async process(job: Job<{ message?: string }>): Promise<{ ok: true; echoed?: string }> {
    this.logger.log(`system job ${job.name} (${job.id})`);
    return { ok: true, echoed: job.data.message };
  }
}
