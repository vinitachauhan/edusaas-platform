import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { type Kysely, sql } from 'kysely';
import { type DataJobKind, type RegionDatabase, withTenant } from '@edusaas/db';
import type { ProviderFor } from '@edusaas/payroll';
import type { ObjectStorage } from '@edusaas/storage';
import { exportEntries, type Trx } from './export';
import { type ImportParams, importErrorsKey, runImport } from './import';
import {
  computeResultSet,
  generateReportCards,
  releaseResultSet,
  type ResultJobParams,
} from './results';
import { computePayroll, type PayrollJobParams, releasePayrollRun } from './payroll';
import { SheetError } from './sheet';
import type { WrittenEntry } from './zip';
import { zipStream } from './zip';

export const DATA_JOBS_QUEUE = 'data-jobs';
const MAX_ATTEMPTS = 3;
/** A running job whose heartbeat is older than this is presumed dead and run again. */
const STALE = '10 minutes';
const HEARTBEAT_MS = 60_000;

export interface FinishedJob {
  id: string;
  tenantId: string;
  kind: DataJobKind;
  status: 'succeeded' | 'failed';
  controlRequestId: string | null;
  privacyRequestId: string | null;
  file: { key: string; size: number; sha256: string; expiresAt: string } | null;
  error: string | null;
  result: Record<string, unknown> | null;
}

export interface Logger {
  log(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface RunnerOptions {
  db: Kysely<RegionDatabase>;
  storage: ObjectStorage;
  /** How long an export file stays downloadable. */
  exportRetentionDays: number;
  /** Statutory payroll providers by country (ADR 0013 §5); payroll jobs fail without. */
  payrollProvider?: ProviderFor;
  /** Called once per job that reached a final state (report to the control plane). */
  onFinished?: (job: FinishedJob) => Promise<void>;
  logger?: Logger;
  now?: () => Date;
}

/** Storage prefixes a tenant's files live under; all are removed when it is deleted. */
export const tenantPrefixes = (tenantId: string) => [`files/${tenantId}/`, `support/${tenantId}/`];
export const exportKey = (tenantId: string, jobId: string) => `exports/${tenantId}/${jobId}.zip`;

const consoleLogger: Logger = { log: console.log, warn: console.warn, error: console.error };

/**
 * Runs data jobs (ADR 0006 §10–11). The `app.data_job` row is the source of truth; a
 * queue only says "look now". A job is claimed with FOR UPDATE SKIP LOCKED inside the
 * tenant's RLS context, so it runs once and can only touch its own tenant.
 */
export class DataJobRunner {
  private readonly log: Logger;
  private readonly now: () => Date;

  constructor(private readonly o: RunnerOptions) {
    this.log = o.logger ?? consoleLogger;
    this.now = o.now ?? (() => new Date());
  }

  private system<T>(tenantId: string, fn: (trx: Trx) => Promise<T>) {
    return withTenant(this.o.db, { tenantId, actorType: 'system' }, fn);
  }

  /** Every job that is due or stalled, across tenants. Returns how many ran. */
  async runPending(): Promise<number> {
    const { rows } = await sql<{
      job_id: string;
      tenant_id: string;
    }>`select * from app.pending_data_jobs(${STALE}::interval)`.execute(this.o.db);
    let n = 0;
    for (const r of rows) if ((await this.run(r.tenant_id, r.job_id)) !== 'skipped') n++;
    return n;
  }

  /** Claims and runs one job. 'skipped' when someone else has it or it is not due. */
  async run(
    tenantId: string,
    jobId: string,
  ): Promise<'succeeded' | 'failed' | 'retry' | 'skipped'> {
    const job = await this.system(tenantId, async (trx) => {
      const j = await trx
        .selectFrom('app.data_job')
        .selectAll()
        .where('id', '=', jobId)
        .where((eb) =>
          eb.or([
            eb.and([eb('status', '=', 'queued'), eb('run_after', '<=', sql<Date>`now()`)]),
            eb.and([
              eb('status', '=', 'running'),
              eb(
                sql`coalesce(heartbeat_at, started_at)`,
                '<',
                sql<Date>`now() - ${STALE}::interval`,
              ),
            ]),
          ]),
        )
        .forUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!j) return null;
      return trx
        .updateTable('app.data_job')
        .set({
          status: 'running',
          attempts: j.attempts + 1,
          started_at: this.now(),
          heartbeat_at: this.now(),
          updated_at: this.now(),
        })
        .where('id', '=', j.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    if (!job) return 'skipped';

    const beat = setInterval(() => {
      void this.system(tenantId, (trx) =>
        trx
          .updateTable('app.data_job')
          .set({ heartbeat_at: this.now() })
          .where('id', '=', jobId)
          .execute(),
      ).catch(() => undefined);
    }, HEARTBEAT_MS);
    beat.unref();
    let outcome: { file: FinishedJob['file']; result: Record<string, unknown> };
    try {
      if (job.kind === 'tenant_deletion') outcome = await this.deleteTenant(tenantId, job.params);
      else if (job.kind === 'import')
        outcome = await this.import(tenantId, job.id, job.attempts, job.params);
      else if (job.kind === 'results_compute')
        outcome = {
          file: null,
          result: await computeResultSet(
            this.o.db,
            tenantId,
            job.id,
            job.params as unknown as ResultJobParams,
          ),
        };
      else if (job.kind === 'report_cards')
        outcome = {
          file: null,
          result: await generateReportCards(
            this.o.db,
            this.o.storage,
            tenantId,
            job.id,
            job.params as unknown as ResultJobParams,
          ),
        };
      else if (job.kind === 'payroll_compute') {
        if (!this.o.payrollProvider) throw new Error('No payroll provider is configured');
        outcome = {
          file: null,
          result: await computePayroll(
            this.o.db,
            tenantId,
            job.id,
            job.params as unknown as PayrollJobParams,
            this.o.payrollProvider,
          ),
        };
      } else outcome = await this.export(tenantId, job.id, job.kind, job.params);
    } catch (e) {
      clearInterval(beat);
      const message = (e as Error).message.slice(0, 1000);
      // Deletions and imports are not repeated automatically: an import that stopped half-way
      // is re-run by the person (rows already imported are then reported as duplicates).
      const retry =
        job.attempts < MAX_ATTEMPTS &&
        job.kind !== 'tenant_deletion' &&
        job.kind !== 'import' &&
        !(e instanceof SheetError);
      this.log.error(
        `Data job ${job.id} (${job.kind}) failed, attempt ${job.attempts}: ${message}`,
      );
      await this.system(tenantId, (trx) =>
        trx
          .updateTable('app.data_job')
          .set(
            retry
              ? {
                  status: 'queued',
                  error: message,
                  run_after: new Date(this.now().getTime() + 2 ** job.attempts * 60_000),
                  updated_at: this.now(),
                }
              : {
                  status: 'failed',
                  error: message,
                  finished_at: this.now(),
                  updated_at: this.now(),
                },
          )
          .where('id', '=', job.id)
          .execute(),
      );
      if (retry) return 'retry';
      if (job.kind === 'results_compute' || job.kind === 'report_cards')
        await releaseResultSet(
          this.o.db,
          tenantId,
          job.id,
          job.params as unknown as ResultJobParams,
        ).catch((err: Error) =>
          this.log.error(`Releasing the result set of job ${job.id} failed: ${err.message}`),
        );
      if (job.kind === 'payroll_compute')
        await releasePayrollRun(
          this.o.db,
          tenantId,
          job.id,
          job.params as unknown as PayrollJobParams,
          message,
        ).catch((err: Error) =>
          this.log.error(`Releasing the payroll run of job ${job.id} failed: ${err.message}`),
        );
      await this.finished({
        ...this.base(job),
        status: 'failed',
        file: null,
        error: message,
        result: null,
      });
      return 'failed';
    }
    clearInterval(beat);
    await this.system(tenantId, async (trx) => {
      await trx
        .updateTable('app.data_job')
        .set({
          status: 'succeeded',
          finished_at: this.now(),
          updated_at: this.now(),
          error: null,
          result: JSON.stringify(outcome.result) as never,
          file_key: outcome.file?.key ?? null,
          file_expires_at: outcome.file ? new Date(outcome.file.expiresAt) : null,
        })
        .where('id', '=', job.id)
        .execute();
      // An access request is answered by its export.
      if (job.privacy_request_id && job.kind === 'person_export')
        await trx
          .insertInto('app.privacy_request_event')
          .values({
            tenant_id: tenantId,
            request_id: job.privacy_request_id,
            kind: 'export_ready',
            actor_type: 'system',
            data: JSON.stringify({ jobId: job.id }) as never,
            at: this.now(),
          })
          .execute();
    });
    await this.finished({
      ...this.base(job),
      status: 'succeeded',
      file: outcome.file,
      error: null,
      result: outcome.result,
    });
    return 'succeeded';
  }

  private base(j: {
    id: string;
    tenant_id: string;
    kind: DataJobKind;
    control_request_id: string | null;
    privacy_request_id: string | null;
  }) {
    return {
      id: j.id,
      tenantId: j.tenant_id,
      kind: j.kind,
      controlRequestId: j.control_request_id,
      privacyRequestId: j.privacy_request_id,
    };
  }

  private async finished(j: FinishedJob) {
    if (!this.o.onFinished) return;
    try {
      await this.o.onFinished(j);
    } catch (e) {
      // The control plane reconciles jobs whose report was lost.
      this.log.warn(`Reporting data job ${j.id} failed: ${(e as Error).message}`);
    }
  }

  /** Reads the uploaded sheet, validates and (mode=import) inserts rows; writes the error report. */
  private async import(
    tenantId: string,
    jobId: string,
    attempts: number,
    params: Record<string, unknown>,
  ) {
    if (attempts > 1)
      throw new SheetError(
        'The import stopped before it finished. Check the list and upload the file again',
      );
    const p = params as unknown as ImportParams;
    const chunks: Buffer[] = [];
    for await (const c of await this.o.storage.get(p.fileKey)) chunks.push(c as Buffer);
    const { result, report } = await runImport(
      this.o.db,
      tenantId,
      jobId,
      p,
      new Uint8Array(Buffer.concat(chunks)),
    );
    if (report)
      await this.o.storage.put(importErrorsKey(tenantId, jobId), Buffer.from(report, 'utf8'), {
        contentType: 'text/csv',
      });
    this.log.log(
      `Import ${jobId} for ${tenantId}: ${result.entity} ${result.mode}, ${result.total} rows, ${result.imported} imported, ${result.failed} failed`,
    );
    return { file: null, result: result as unknown as Record<string, unknown> };
  }

  /** Builds the ZIP in one repeatable-read snapshot of the tenant and streams it to storage. */
  private async export(
    tenantId: string,
    jobId: string,
    kind: DataJobKind,
    params: Record<string, unknown>,
  ) {
    const subjectUserId = kind === 'person_export' ? String(params.userId ?? '') : undefined;
    if (kind === 'person_export' && !subjectUserId)
      throw new Error('person_export needs params.userId');
    const key = exportKey(tenantId, jobId);
    const written: WrittenEntry[] = [];
    const hash = createHash('sha256');
    let size = 0;
    await this.o.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        await sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', '', true), set_config('app.actor_type', 'system', true)`.execute(
          trx,
        );
        const zip = Readable.from(
          zipStream(
            exportEntries(
              trx,
              {
                kind: kind as 'tenant_export' | 'person_export',
                tenantId,
                subjectUserId,
                now: this.now(),
              },
              written,
            ),
            written,
          ),
        );
        const count = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            hash.update(chunk);
            size += chunk.length;
            cb(null, chunk);
          },
        });
        zip.on('error', (e) => count.destroy(e));
        await this.o.storage.put(key, zip.pipe(count), { contentType: 'application/zip' });
      });
    const expiresAt = new Date(
      this.now().getTime() + this.o.exportRetentionDays * 86_400_000,
    ).toISOString();
    const tables = written.filter((w) => w.path.startsWith('json/')).length;
    const sha256 = hash.digest('hex');
    this.log.log(`Export ${jobId} for ${tenantId}: ${tables} tables, ${size} bytes`);
    return { file: { key, size, sha256, expiresAt }, result: { tables, bytes: size, sha256 } };
  }

  /**
   * Deletes every row of the tenant in one transaction (app.purge_tenant checks this job is
   * running and due), then its files. The final export is kept for `keepExportDays`.
   */
  private async deleteTenant(tenantId: string, params: Record<string, unknown>) {
    const counts = await this.system(tenantId, async (trx) => {
      const { rows } = await sql<{ members: string; students: string }>`
        select (select count(*) from app.membership) as members, (select count(*) from app.student) as students`.execute(
        trx,
      );
      await sql`select app.purge_tenant(${tenantId}::uuid)`.execute(trx);
      const exportJobId = typeof params.exportJobId === 'string' ? params.exportJobId : null;
      const keepDays = typeof params.keepExportDays === 'number' ? params.keepExportDays : 30;
      if (exportJobId)
        await trx
          .updateTable('app.data_job')
          .set({
            file_expires_at: new Date(this.now().getTime() + keepDays * 86_400_000),
            updated_at: this.now(),
          })
          .where('id', '=', exportJobId)
          .where('file_deleted_at', 'is', null)
          .execute();
      return { members: Number(rows[0]!.members), students: Number(rows[0]!.students) };
    });
    let files = 0;
    for (const prefix of tenantPrefixes(tenantId))
      files += await this.o.storage.deletePrefix(prefix);
    this.log.log(
      `Tenant ${tenantId} deleted: ${counts.members} members, ${counts.students} students, ${files} files`,
    );
    return { file: null, result: { ...counts, files } };
  }

  /** Deletes export files past their expiry, in every tenant. Returns how many. */
  async sweepExpired(): Promise<number> {
    const { rows } = await sql<{
      job_id: string;
      tenant_id: string;
      file_key: string;
    }>`select * from app.expired_data_files()`.execute(this.o.db);
    for (const r of rows) {
      try {
        await this.o.storage.delete(r.file_key);
        await this.system(r.tenant_id, (trx) =>
          trx
            .updateTable('app.data_job')
            .set({ file_deleted_at: this.now(), updated_at: this.now() })
            .where('id', '=', r.job_id)
            .execute(),
        );
      } catch (e) {
        this.log.warn(`Could not delete expired export ${r.file_key}: ${(e as Error).message}`);
      }
    }
    return rows.length;
  }
}
