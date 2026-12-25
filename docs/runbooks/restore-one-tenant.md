# Runbook: restore one tenant to a point in time

When: one school lost or damaged data (a bad import, a mistaken bulk delete, a bug) and asks for it back. Other tenants must not be affected. Design: [ADR 0015 section 4](../adr/0015-launch-hardening.md).

**Agree with the school first:** a restore replaces **all** of the tenant's data with the copy at the chosen time. Anything entered after that time is lost unless they re-enter it. Get the org owner's written go-ahead, with the time, in the support ticket.

## 1. Find the time

Use the tenant audit log (Admin console, or `app.audit_log` for the tenant) to find the moment just before the damage. Pick a time one minute before it, in UTC. The window is the last 14 days (PITR). Older than that, use the daily snapshot (30 days) closest before the damage.

## 2. Restore a copy

The copy is a new instance; production is not touched.

```sh
aws rds restore-db-instance-to-point-in-time \
  --source-db-instance-identifier <instance> \
  --target-db-instance-identifier restore-<ticket>-<yyyymmdd> \
  --restore-time <YYYY-MM-DDTHH:MM:SSZ> \
  --db-subnet-group-name <subnet group> --vpc-security-group-ids <db security group> \
  --no-multi-az --no-publicly-accessible
aws rds wait db-instance-available --db-instance-identifier restore-<ticket>-<yyyymmdd>
```

Use the instance the tenant lives on: the shared one, or `dedicated-<key>` for an Enterprise tenant.

## 3. Dry run

From the migration task (with a command override) or a bastion with the owner URLs:

```sh
pnpm tenant:restore <tenant-id> "<owner url of the restored copy>" --dry-run
```

It lists, per table, the rows that would be added, changed and removed. Attach the output to the ticket, and check that it matches what the school reported.

## 4. Restore

```sh
pnpm tenant:restore <tenant-id> "<owner url of the restored copy>"
```

The tenant is read-only while it runs, then back to normal. Only that tenant's rows change; identity (sign-ins, passwords, MFA) and the tenant's own settings row are not touched. Add `--include-tenant-row` only if the settings themselves were damaged.

## 5. Finish

- Ask the school to check, and close the ticket with the dry-run output and the restore time.
- Delete the restored instance: `aws rds delete-db-instance --db-instance-identifier restore-<ticket>-<yyyymmdd> --skip-final-snapshot`. Its data is personal data and must not linger.
- Note the restore (tenant, time chosen, operator, ticket) in the change log.

If both databases are not on the same migration (a release happened after the restore time), the tool refuses. Run the migration task against the restored copy first, with its owner URL as the target.
