# Runbook: the database

Alarms: `<name>-<database>-db-cpu` (CPU above 80% for 15 minutes) and `<name>-<database>-db-storage` (under 20 GB free), for the shared database and each dedicated one, and the control plane's `-db-cpu`. Also reached from [api-down.md](api-down.md) and [slow-api.md](slow-api.md).

Never run ad-hoc writes in production without a second person and a ticket. Reads go through a read-only session: `set default_transaction_read_only = on`.

## Unreachable

1. RDS console → the instance → Events. A **Multi-AZ failover** takes 1–2 minutes; the app reconnects by itself. Wait, then check `/health/ready`.
2. If the instance is `storage-full`: increase allocated storage now (`aws rds modify-db-instance --allocated-storage <gb> --apply-immediately`). Storage autoscaling should prevent this; check why it did not.
3. If it is `incompatible-parameters` or failed: open an AWS support case at the highest severity, and prepare [disaster-recovery.md](disaster-recovery.md), case A.

## CPU high

1. Performance Insights → top SQL. Note the query and the tenant if visible (`application_name` and the `app.tenant_id` setting).
2. A runaway query: cancel it: `select pg_cancel_backend(<pid>)`. Use `pg_terminate_backend` only if cancel does not work.
3. A missing index: add it in a migration (`create index concurrently`; the migration lint requires it). Never create indexes by hand in production.
4. A tenant on the shared database consistently heavy: talk to them about Enterprise placement ([tenant-move.md](tenant-move.md)).
5. Sustained growth: change the instance class with an apply in a quiet window. Multi-AZ makes it a failover of about a minute.

## Storage low

1. Check what grew: `select relname, pg_size_pretty(pg_total_relation_size(oid)) from pg_class order by pg_total_relation_size(oid) desc limit 20;`
2. Audit logs, notifications and outbox tables grow fastest. There is no automatic pruning for the audit log by design (it is evidence); plan partitioning or archiving to S3 if it dominates.
3. Increase storage now and fix the cause after.

## Connections exhausted

`remaining connection slots are reserved` in the logs: tasks scaled out past the database's `max_connections`. Each API task holds two pools (app and auth) of `DATABASE_POOL_MAX` connections (default 10) per database, so 30 tasks use about 600. Lower `DATABASE_POOL_MAX` in `app_environment` or scale down, then plan RDS Proxy or a bigger class.

## Dedicated databases

The same steps apply to `edusaas-production-<region>-dedicated-<key>` (underscores in the key become dashes). Only that tenant is affected (503 `tenant_unavailable`). Tell the school's contact directly as well as on the status page.
