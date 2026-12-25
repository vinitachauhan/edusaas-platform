# Runbook: move a tenant to (or from) a dedicated database

When: an Enterprise tenant has signed for a dedicated database, or leaves Enterprise. Design: [ADR 0015 section 2](../adr/0015-launch-hardening.md).

**Effect on the school:** read-only for the move. That is about 35 seconds plus the copy time; the dry run shows the row counts (roughly 1 minute per million rows). Agree a window with the school, outside school hours in its time zone, and never on a peak day ([peak-events.md](../operations/peak-events.md)).

## Prepare

1. The dedicated database exists, is migrated, and has its worker running ([production-apply.md](production-apply.md), "Adding an Enterprise dedicated database").
2. Post a maintenance notice on the status page for the tenant's window, if the school wants one ([status-page.md](status-page.md)).
3. Run the move task (the migration task with a command override) or a bastion session with the owner URLs in its environment: `DATABASE_OWNER_URL` and `DEDICATED_DATABASE_OWNER_URLS`.

## Move

```sh
pnpm tenant:move <tenant-id> <key> --dry-run      # row counts per table; nothing changes
pnpm tenant:move <tenant-id> <key> --purge-source # the move
```

The tool:

1. refuses unless both databases are on the same migration
2. turns on maintenance (writes answer 503 `tenant_maintenance`) and waits 35 s for every API task to see it
3. copies every tenant table in one snapshot, then compares the row count and an md5 of every row, per table
4. switches the route, turns maintenance off, and (with `--purge-source`) deletes the old copy, keeping only the `app.tenant` row

On any failure it turns maintenance off and leaves the route as it was. The school is back on its old database, and nothing is lost. Keep the output with the change record.

## Check

- Sign in as a test member of the tenant: data is there, and a write works.
- `select database_key, maintenance from app.tenant_route where tenant_id = '<id>'` on the shared database shows the new key and `false`.
- Data jobs (exports, imports) run: the dedicated worker's log shows the job.

## Move back to shared

`pnpm tenant:move <tenant-id> shared --purge-source`, and the same checks. Remove the worker and database only after 30 days, once its backups are no longer needed.
