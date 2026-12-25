# Load tests

`pnpm test:load` seeds 5,000 students in 125 sections and 5,000 staff, starts the real API and worker against PostgreSQL 18, and runs the peak-day scenarios ([peak-events.md](../peak-events.md)). It fails if a target is missed. `LOAD_OUT=<file>` writes the result.

## 2026-12-25, local ([2026-12-25-local.json](2026-12-25-local.json))

One Windows laptop running everything: the load generator, the API, the worker and the database. 50 concurrent clients, no think time.

| Scenario                           | Requests | Errors | p50    | p95                               | Target         | Result |
| ---------------------------------- | -------- | ------ | ------ | --------------------------------- | -------------- | ------ |
| Results-day reads                  | 3,000    | 0      | 596 ms | **731 ms**                        | p95 < 2 s      | Pass   |
| Attendance save (per task, 17)     | 63       | 0      | 306 ms | **475 ms**                        | p95 < 1 s      | Pass   |
| Attendance burst (one process, 50) | 62       | 0      | 637 ms | 874 ms                            | recorded       | —      |
| Fee invoices for 5,000 students    | 1 job    | 0      |        | 26.1 s                            | background job | Pass   |
| Fee deadline (list and pay)        | 3,000    | 0      | 755 ms | **1,324 ms**                      | p95 < 2 s      | Pass   |
| Payroll for 5,000 staff            | 1 job    | 0      |        | accepted in 39 ms, done in 11.7 s | background job | Pass   |
| Reads during payroll               | 1,000    | 0      | 538 ms | **833 ms**                        | p95 < 2 s      | Pass   |

## Reading these numbers

- **Attendance is measured per task.** In production, saves spread across many API tasks. The asserted figure is 50 clients shared over three tasks (17 each, the production minimum). The burst of all 50 on one process is recorded, not asserted: it was 874 ms this run, and 1,085 ms in an earlier run. A single process is not how production runs, but the margin is thin. Keep `api_min_tasks` at 3 or more, and raise it for the morning peak if staging shows the same.
- **Everything shared one machine**, so the generator competed with the server for CPU. Staging on real instances should do better per task, but it adds network latency.
- **Not yet covered:** admissions opening, the start of the school year (imports), and live classes (the media path is tested separately, ADR 0012).
- **Before launch:** run the same scenarios against staging at production size ([peak-events.md](../peak-events.md)), as below.

## Against staging

`pnpm --filter @edusaas/integration-tests test:load:staging` runs the results-day, attendance and fee-deadline scenarios against a deployed region over HTTPS. Nothing runs locally but the load generator.

1. Create a load tenant on staging: Enterprise plan, one branch, a current academic year, and the attendance daily lock at 23:59. Create a custom role with structure, student, attendance and fee permissions, and an API key holding it.
2. Raise the per-key limit for the run: set `API_KEY_RATE_PER_MINUTE=100000` on the staging API tasks. One key stands in for hundreds of teachers' sessions. Put it back afterwards.
3. Run from a machine near the region:
   ```sh
   LOAD_BASE_URL=https://api-in.<staging domain> LOAD_TENANT_ID=<id> LOAD_API_KEY=<eak_…> \
   LOAD_CONFIRM=staging LOAD_OUT=docs/operations/load/<date>-staging-in.json \
   pnpm --filter @edusaas/integration-tests test:load:staging
   ```
   The first run seeds 125 sections of 40 students and the fee invoices through the API; later runs reuse them. The suite refuses to start without `LOAD_CONFIRM=staging`.
4. Payroll is not in this suite: no API key may run payroll. On staging, run a payroll for the load tenant from the app during the reads, and read the job's duration from the worker logs.
5. Record the results here, and set `api_min_tasks` and `peak_windows` from them (go-live R4).

The suite was proven against a local stand-in for staging (the full stack on this machine, a real API key, the raised limit):

## 2026-12-25, staging suite on a local stand-in ([2026-12-25-staging-suite-local.json](2026-12-25-staging-suite-local.json))

| Scenario                         | Requests | Errors | p50    | p95        | Target    | Result |
| -------------------------------- | -------- | ------ | ------ | ---------- | --------- | ------ |
| Seed through the API (first run) | 5,000    | 0      |        | 54.8 s     | —         | —      |
| Results-day reads                | 3,000    | 0      | 294 ms | **356 ms** | p95 < 2 s | Pass   |
| Attendance save (50 at once)     | 125      | 0      | 534 ms | **647 ms** | p95 < 1 s | Pass   |
| Fee deadline (pay and statement) | 3,000    | 0      | 480 ms | **866 ms** | p95 < 2 s | Pass   |

A second run created no students and passed again. These numbers prove the suite, not staging: they come from one laptop, like the table above.
