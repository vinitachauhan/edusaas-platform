import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { WORKER_ENV, type WorkerEnv } from './env';
import { HealthController } from './health/health.controller';
import { DataJobRunnerHost, DataJobsProcessor } from './queues/data-jobs.processor';
import { QUEUES } from './queues/queue-names';
import { SystemProcessor } from './queues/system.processor';

@Module({})
export class AppModule {
  static register(env: WorkerEnv): DynamicModule {
    const queueing = env.REDIS_URL
      ? {
          imports: [
            BullModule.forRoot({ connection: { url: env.REDIS_URL } }),
            BullModule.registerQueue({ name: QUEUES.system }),
            ...(env.DATABASE_URL ? [BullModule.registerQueue({ name: QUEUES.dataJobs })] : []),
          ],
          providers: [
            SystemProcessor,
            ...(env.DATABASE_URL ? [DataJobRunnerHost, DataJobsProcessor] : []),
          ],
        }
      : { imports: [], providers: [] };
    return {
      module: AppModule,
      imports: queueing.imports,
      controllers: [HealthController],
      providers: [{ provide: WORKER_ENV, useValue: env }, ...queueing.providers],
    };
  }
}
