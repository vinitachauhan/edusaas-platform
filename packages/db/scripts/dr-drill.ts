/**
 * Disaster-recovery drill on a throwaway local cluster (ADR 0015 section 4).
 *
 *   pnpm dr:drill [--out <report.json>] [--archive-timeout <seconds>]
 *
 * Exercises the same mechanism production relies on (a base backup plus archived
 * WAL, replayed to a point in time) and measures it against the targets in the
 * requirements: RPO 15 minutes, RTO 4 hours.
 *
 *   1. A primary with WAL archiving; a writer commits a timestamped row every 100 ms.
 *   2. Base backup (pg_backup_start, file copy, pg_backup_stop), as RDS snapshots do.
 *   3. Scenario A, a bad change: rows are deleted by mistake. A new cluster is
 *      restored to the moment before (recovery_target_time). Every row up to that
 *      moment must be there.
 *   4. Scenario B, the primary is lost: it is killed mid-write and its disk is
 *      abandoned. A new cluster replays all archived WAL. RPO is the age of the
 *      newest committed row that did not survive; RTO is the restore's wall time.
 *
 * The production drill (quarterly) restores the RDS instance itself; the runbook
 * docs/runbooks/disaster-recovery.md has the steps and links back here for the
 * mechanism. Nothing here touches any database but the drill's own.
 */
import type { ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const ARCHIVE_TIMEOUT = Number(opt('--archive-timeout') ?? 10);
const RPO_TARGET_S = 15 * 60;
const RTO_TARGET_S = 4 * 3600;

const root = mkdtempSync(path.join(tmpdir(), 'edusaas-drill-'));
const dirs = {
  primary: path.join(root, 'primary'),
  archive: path.join(root, 'wal-archive'),
  base: path.join(root, 'base-backup'),
  restoreA: path.join(root, 'restore-a'),
  restoreB: path.join(root, 'restore-b'),
};
mkdirSync(dirs.archive, { recursive: true });
const win = process.platform === 'win32';
const nativePath = (p: string) => (win ? p.replace(/\//g, '\\') : p);
const archiveCommand = win
  ? `copy /Y "%p" "${nativePath(dirs.archive)}\\%f"`
  : `test ! -f '${dirs.archive}/%f' && cp '%p' '${dirs.archive}/%f'`;
const restoreCommand = win
  ? `copy /Y "${nativePath(dirs.archive)}\\%f" "%p"`
  : `cp '${dirs.archive}/%f' '%p'`;
const port = () => 56000 + Math.floor(Math.random() * 3000);
const log = (m: string) => console.log(`[drill ${new Date().toISOString()}] ${m}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const logs: Record<string, string[]> = {};
function server(dir: string, p: number, flags: string[] = []) {
  const lines = (logs[path.basename(dir)] = [] as string[]);
  return new EmbeddedPostgres({
    databaseDir: dir,
    user: 'postgres',
    password: 'postgres',
    port: p,
    persistent: true,
    postgresFlags: flags,
    onLog: (m) => lines.push(String(m).trimEnd()),
    onError: (m) => lines.push(String(m).trimEnd()),
  });
}

async function client(p: number) {
  const c = new pg.Client({
    connectionString: `postgres://postgres:postgres@localhost:${p}/postgres`,
  });
  c.on('error', () => undefined);
  await c.connect();
  return c;
}

async function stopHard(s: EmbeddedPostgres) {
  const child = (s as unknown as { process?: ChildProcess }).process;
  child?.kill('SIGKILL');
  await sleep(1500);
  child?.stdout?.destroy();
  child?.stderr?.destroy();
}

async function stop(s: EmbeddedPostgres) {
  try {
    await s.stop();
  } catch {
    await stopHard(s);
  }
}

/** A new cluster from the base backup, replaying archived WAL up to `target` (or the end). */
async function restore(dir: string, target: Date | null) {
  const started = Date.now();
  cpSync(dirs.base, dir, { recursive: true });
  writeFileSync(path.join(dir, 'recovery.signal'), '');
  appendFileSync(
    path.join(dir, 'postgresql.auto.conf'),
    [
      '',
      // Configuration-file strings treat backslashes as escapes (Windows paths).
      `restore_command = '${restoreCommand.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`,
      target
        ? `recovery_target_time = '${target.toISOString().replace('T', ' ').replace('Z', '+00')}'`
        : '',
      `recovery_target_action = 'promote'`,
      `archive_mode = 'off'`,
      '',
    ].join('\n'),
  );
  const p = port();
  const s = server(dir, p);
  log(`restoring ${path.basename(dir)} on port ${p}${target ? ` to ${target.toISOString()}` : ''}`);
  await s.start();
  log(`${path.basename(dir)} accepts connections`);
  // start() returns once connections are accepted; promotion follows recovery.
  const c = await client(p);
  for (let i = 0; i < 600; i++) {
    const r = await c.query<{ r: boolean }>('select pg_is_in_recovery() as r');
    if (!r.rows[0]!.r) break;
    await sleep(500);
  }
  return { s, c, seconds: (Date.now() - started) / 1000 };
}

const report: Record<string, unknown> = {
  ranAt: new Date().toISOString(),
  postgres: '',
  archiveTimeoutSeconds: ARCHIVE_TIMEOUT,
  targets: { rpoSeconds: RPO_TARGET_S, rtoSeconds: RTO_TARGET_S },
};
let exitCode = 0;

const primaryPort = port();
const primary = server(dirs.primary, primaryPort, [
  '-c',
  'wal_level=replica',
  '-c',
  'archive_mode=on',
  '-c',
  `archive_command=${archiveCommand}`,
  '-c',
  `archive_timeout=${ARCHIVE_TIMEOUT}`,
]);
let primaryKilled = false;
const writerState = { stop: false, lastCommitted: null as Date | null, rows: 0 };
let writer: Promise<void> = Promise.resolve();

try {
  log(`working in ${root}`);
  await primary.initialise();
  await primary.start();
  const admin = await client(primaryPort);
  report.postgres = (await admin.query<{ v: string }>('select version() as v')).rows[0]!.v;
  await admin.query(`create schema drill;
    create table drill.event (id bigint generated always as identity primary key,
                              at timestamptz not null default clock_timestamp(),
                              note text not null)`);

  // The writer: one committed row every 100 ms, remembering the newest commit.
  const w = await client(primaryPort);
  writer = (async () => {
    while (!writerState.stop) {
      try {
        const r = await w.query<{ at: Date }>(
          `insert into drill.event (note) values ('tick') returning at`,
        );
        writerState.lastCommitted = r.rows[0]!.at;
        writerState.rows++;
      } catch {
        break; // the primary went away (scenario B)
      }
      await sleep(100);
    }
  })();

  await sleep(2000);
  log('base backup: pg_backup_start, copy, pg_backup_stop');
  const b = await client(primaryPort);
  await b.query(`select pg_backup_start('edusaas-drill', true)`);
  cpSync(dirs.primary, dirs.base, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(dirs.primary, src);
      return !(
        rel === 'postmaster.pid' ||
        rel === 'postmaster.opts' ||
        (rel.startsWith('pg_wal' + path.sep) && rel !== path.join('pg_wal', 'archive_status'))
      );
    },
  });
  const stopRow = await b.query<{ labelfile: string; spcmapfile: string }>(
    `select labelfile, spcmapfile from pg_backup_stop(true)`,
  );
  writeFileSync(path.join(dirs.base, 'backup_label'), stopRow.rows[0]!.labelfile);
  if (stopRow.rows[0]!.spcmapfile)
    writeFileSync(path.join(dirs.base, 'tablespace_map'), stopRow.rows[0]!.spcmapfile);
  mkdirSync(path.join(dirs.base, 'pg_wal', 'archive_status'), { recursive: true });
  await b.end();

  // Scenario A: a bad change after some more writes.
  await sleep(3000);
  const beforeMistake = new Date();
  await sleep(300);
  const keptA = Number(
    (
      await admin.query<{ n: string }>(`select count(*) n from drill.event where at <= $1`, [
        beforeMistake,
      ])
    ).rows[0]!.n,
  );
  await admin.query(`delete from drill.event where id % 2 = 0`);
  log(`scenario A: deleted rows by mistake after ${beforeMistake.toISOString()}`);
  await sleep(1000);
  // Make sure the WAL holding the target time is archived before restoring from it.
  await admin.query('select pg_switch_wal()');
  await sleep(2000);

  log(`archived WAL: ${readdirSync(dirs.archive).join(', ') || 'none'}`);
  const a = await restore(dirs.restoreA, beforeMistake);
  const gotA = Number(
    (
      await a.c.query<{ n: string }>(`select count(*) n from drill.event where at <= $1`, [
        beforeMistake,
      ])
    ).rows[0]!.n,
  );
  const afterA = Number(
    (
      await a.c.query<{ n: string }>(`select count(*) n from drill.event where at > $1`, [
        beforeMistake,
      ])
    ).rows[0]!.n,
  );
  report.scenarioA = {
    target: beforeMistake.toISOString(),
    rowsExpected: keptA,
    rowsRestored: gotA,
    rowsAfterTarget: afterA,
    restoreSeconds: a.seconds,
    pass: gotA === keptA && afterA === 0,
  };
  log(`scenario A: ${gotA}/${keptA} rows back, ${afterA} after the target, ${a.seconds}s`);
  await a.c.end();
  await stop(a.s);

  // Scenario B: the primary is lost mid-write.
  await sleep(ARCHIVE_TIMEOUT * 1000 + 3000);
  await admin.end().catch(() => undefined);
  log('scenario B: killing the primary');
  await stopHard(primary);
  primaryKilled = true;
  writerState.stop = true;
  await writer;
  await w.end().catch(() => undefined);
  const lastCommitted = writerState.lastCommitted!;

  const bRestore = await restore(dirs.restoreB, null);
  const newest = (
    await bRestore.c.query<{ at: Date | null }>(`select max(at) as at from drill.event`)
  ).rows[0]!.at;
  const rpo = newest ? Math.max(0, (lastCommitted.getTime() - newest.getTime()) / 1000) : Infinity;
  report.scenarioB = {
    lastCommittedOnPrimary: lastCommitted.toISOString(),
    newestRestored: newest?.toISOString() ?? null,
    rpoSeconds: rpo,
    rtoSeconds: bRestore.seconds,
    pass: rpo <= RPO_TARGET_S && bRestore.seconds <= RTO_TARGET_S,
  };
  log(`scenario B: RPO ${rpo.toFixed(1)}s, RTO ${bRestore.seconds.toFixed(1)}s`);
  await bRestore.c.end();
  await stop(bRestore.s);

  const pass =
    (report.scenarioA as { pass: boolean }).pass && (report.scenarioB as { pass: boolean }).pass;
  report.pass = pass;
  if (!pass) exitCode = 1;
} catch (e) {
  report.error = (e as Error).message;
  for (const [name, lines] of Object.entries(logs))
    console.error(`--- ${name} log (last 25 lines)\n${lines.slice(-25).join('\n')}`);
  report.pass = false;
  exitCode = 1;
} finally {
  writerState.stop = true;
  await writer.catch(() => undefined);
  // stop() on a killed server waits for an exit that already happened.
  if (!primaryKilled) await stop(primary).catch(() => undefined);
  if (process.env.DRILL_LOGS)
    for (const [name, lines] of Object.entries(logs))
      console.error(`--- ${name} log\n${lines.slice(-40).join('\n')}`);
  const out = opt('--out');
  const text = JSON.stringify(report, null, 2);
  if (out) writeFileSync(out, text + '\n');
  console.log(text);
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  } catch {
    log(`could not remove ${root} (Windows may still hold it); it is in the temp folder`);
  }
  process.exit(exitCode);
}
