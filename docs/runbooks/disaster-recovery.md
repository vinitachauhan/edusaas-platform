# Runbook: disaster recovery and the quarterly drill

Targets (draft): **RPO 15 minutes, RTO 4 hours.** Mechanism: RDS automated backups with point-in-time recovery (WAL shipped every 5 minutes), daily snapshots kept 30 days, and copies in the backup region. Design: [ADR 0015 section 4](../adr/0015-launch-hardening.md). Local proof of the mechanism: `pnpm dr:drill` (latest result in [drills/](../operations/drills/)).

## Which case is this?

| Case                                            | Do                                                                    |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| One school's data damaged                       | [restore-one-tenant.md](restore-one-tenant.md)                        |
| A database instance failed                      | Nothing: Multi-AZ fails over in 1–2 minutes. Check the app recovered. |
| Many tenants' data damaged (bad migration, bug) | A. Restore the instance to a point in time                            |
| The region is unusable                          | B. Restore in the backup region                                       |

Declare an incident first (SEV1, [on-call.md](../operations/on-call.md)) and update the status page ([status-page.md](status-page.md)).

## A. Restore the instance to a point in time

1. Stop writes: scale the API and worker services to 0 in that region (`aws ecs update-service --desired-count 0`). Post "major outage" on the status page.
2. Pick the time (UTC) just before the damage, from the audit log or the deploy log.
3. Restore to a new instance (`aws rds restore-db-instance-to-point-in-time`, Multi-AZ, same parameter group, subnet group and security group, encrypted with the region key).
4. Check the restored data: row counts on key tables, the latest audit entries are before the chosen time.
5. Point the app at it: update the `DATABASE_URL` and `DATABASE_AUTH_URL` secrets (and the owner URL) to the new endpoint. Then scale the services back up.
6. Keep the damaged instance (stopped, not deleted) for 30 days for analysis.
7. Afterwards, import the restored instance into Terraform state (`terraform import`), or rename it to the original identifier, so the next apply does not fight it.

## B. Region lost

1. Restore the latest replicated backup in the backup region (Hyderabad for India, us-east-1 for the US): `aws rds restore-db-instance-to-point-in-time --source-db-instance-automated-backups-arn <replicated backup arn> --use-latest-restorable-time`.
2. Apply the region stack in the backup region with the restored endpoint (a copy of the stack with `region` and `backup_region` swapped). The images are in ECR; replicate the repositories in advance (go-live checklist).
3. Move DNS for the region's API to the new load balancer. Tenants in that region keep their data residency: Hyderabad is in India, and us-east-1 is in the US.
4. Expect the RPO to be the replication lag (minutes) and the RTO to be about 2–3 hours, most of it the restore.

## Quarterly drill (on staging, never production)

1. Note the time T. Write a marker row in a test tenant (an attendance mark), wait 10 minutes, then delete that tenant's students.
2. Do A, steps 2–4, to time T + 5 minutes into a new instance. Time it.
3. Do a per-tenant restore from it ([restore-one-tenant.md](restore-one-tenant.md)) and check the students are back and the marker row exists.
4. Record in `docs/operations/drills/<date>-cloud.md`: T, the restore time chosen, the data loss in minutes (RPO), the time from start to service back (RTO), and anything that went wrong.
5. **Pass:** RPO under 15 minutes, RTO under 4 hours, and the tenant restored with no other tenant changed. A failed drill is a SEV3 with an owner to fix it before the next quarter.
6. Delete the drill instances.
