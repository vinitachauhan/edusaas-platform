/** One queue per job family (IMPLEMENTATION_PLAN D12). Families are added phase by phase. */
export const QUEUES = {
  system: 'system',
  /**
   * Exports and tenant deletion (ADR 0006 §11); the name is shared with the regional API.
   * A worker deployed for an Enterprise dedicated database (DATABASE_KEY, ADR 0015
   * section 2) takes that database's queue, data-jobs-<key>. Read at load time because
   * @Processor needs the name when the class is declared.
   */
  dataJobs: process.env.DATABASE_KEY ? `data-jobs-${process.env.DATABASE_KEY}` : 'data-jobs',
};

export type QueueName = string;

/** Every job payload carries tenant_id, or is explicitly a system job (§4.2). */
export type JobScope = { tenantId: string } | { system: true };
