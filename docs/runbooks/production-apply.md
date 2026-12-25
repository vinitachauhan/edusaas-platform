# Runbook: production apply and deploys

Who: an operator with production AWS credentials, with a second engineer reviewing. Never from a laptop session that also holds other work, and never by an assistant.

Stacks (`infra/terraform/stacks/`), applied in this order the first time:

| Order | Stack       | Region                           | Holds                                                          |
| ----- | ----------- | -------------------------------- | -------------------------------------------------------------- |
| 1     | `status`    | us-east-1                        | The status page (apart from everything else)                   |
| 2     | `global`    | ap-south-1 (+ backup, us-east-1) | Control plane, auth edge, web and admin sites, global database |
| 3     | `region-in` | ap-south-1 (+ backup ap-south-2) | India data plane                                               |
| 4     | `region-us` | us-west-2 (+ backup us-east-1)   | US data plane                                                  |

## Before the first apply

1. Create the state buckets and lock tables, one per stack, with versioning and encryption. Write `backend.hcl` for each (not committed).
2. Create the secrets in Secrets Manager under `edusaas/production/...` (the names are in each `production.tfvars.example`). Generate tokens and keys with `openssl rand -base64 32`. Never paste a secret into a tfvars file, a ticket or chat.
3. Request ACM certificates: `*.<base domain>` and `admin.<base domain>` in us-east-1 for CloudFront, and the regional certificates in ap-south-1 and us-west-2, covering the API and the SFU (`live-<region>.<base domain>`). Validate them by DNS. After the apply, point the SFU name at the `sfu` output's load balancer.
4. Create the SNS topic for on-call paging and subscribe the paging tool ([on-call.md](../operations/on-call.md)).
5. After the `global` apply, give the repository's `production` environment a required reviewer and its variables (listed at the top of `.github/workflows/release.yml`), with `AWS_RELEASE_ROLE_ARN` from the `release_role_arn` output.
6. Copy each `production.tfvars.example` to `production.tfvars` and fill it in. `*.tfvars` is ignored by git.

## Apply a stack

```sh
cd infra/terraform/stacks/<stack>
terraform init -backend-config=backend.hcl
terraform plan -var-file=production.tfvars -out=plan.out
```

1. The reviewer reads the plan. **Stop** if it destroys or replaces a database, a bucket, a KMS key or a backup vault. Those must never be replaced in an apply; find out why first.
2. `terraform apply plan.out`
3. Record the apply (who, when, plan summary) in the change log.

## Release (every deploy)

1. **CI is green on the commit**, including the migration lint and the image builds.
2. **Run the release workflow** (Actions → Release, or push a `v*` tag). A reviewer approves the `production` environment. It runs the full CI again, builds each image once, pushes it to ECR, signs the digest with Sigstore, attaches provenance and an SBOM, and uploads the web and admin sites. Its summary lists the digests. Nobody builds production images on a laptop.
3. **Verify every digest before it goes into a tfvars file.** The signature must come from this repository's release workflow:
   ```sh
   cosign verify <account>.dkr.ecr.ap-south-1.amazonaws.com/edusaas-api@sha256:<digest> \
     --certificate-identity-regexp '^https://github.com/<owner>/<repository>/.github/workflows/release.yml@refs/' \
     --certificate-oidc-issuer https://token.actions.githubusercontent.com
   ```
   **Stop** if any verification fails. Terraform refuses any image not pinned by digest. For the US stack, use the same digest at the `us-west-2` registry: replication copies the image and its signature. Pin the LiveKit server and egress images by digest.
4. **Migrate each region first.** Set the new `migrate_image` digest and apply, then run the task from the `migrate_task` output and wait for it:
   ```sh
   aws ecs run-task --cluster <cluster> --task-definition <task_definition> --launch-type FARGATE \
     --network-configuration "awsvpcConfiguration={subnets=[<subnets>],securityGroups=[<security_group>]}"
   aws ecs wait tasks-stopped --cluster <cluster> --tasks <task arn>
   aws ecs describe-tasks --cluster <cluster> --tasks <task arn> --query 'tasks[0].containers[0].exitCode'
   ```
   The exit code must be 0. The task migrates the shared database, then every dedicated database. If it fails, stop: the old release still runs, and the migrations are expand-only, so the database is safe for it. Read the task log (`/edusaas/production/<region>/migrate`).
5. **Then the services.** Set `api_image` and `worker_image` to the new digests and apply. ECS rolls the tasks: new ones must pass `/health/ready` before old ones drain. A failed rollout rolls itself back (circuit breaker).
6. **Watch for 15 minutes:** 5xx, p95 latency and healthy hosts on the dashboard, and error reporting for new issues.
7. Global services (control plane, auth edge) follow the same order: migrate the global database, then the services. The web and admin sites were uploaded by the release workflow; uploads never delete old `_next/static` files, so open tabs keep working.

## Rolling back

- **Services:** apply the previous digests. The previous release works on the new schema, because migrations are expand-only.
- **Migrations are not rolled back in production.** A bad migration is fixed forward with a new one. Running `down` in production needs the engineering lead's sign-off and a fresh snapshot first.

## Adding an Enterprise dedicated database

1. Add the key to `dedicated_databases` and apply. The instance is created.
2. Create the roles on it (`packages/db/sql/local-roles.sql` is the template; use real passwords from Secrets Manager).
3. Add its owner URL to the `DEDICATED_DATABASE_OWNER_URLS` secret, and its app and auth URLs to the `DEDICATED_DATABASES` secret.
4. Run the migration task, then add its app URL secret to `dedicated_worker_database_urls` and apply. A worker for its queue starts.
5. Restart the API tasks so they read the new `DEDICATED_DATABASES` (`aws ecs update-service --force-new-deployment`).
6. Move the tenant ([tenant-move.md](tenant-move.md)).
