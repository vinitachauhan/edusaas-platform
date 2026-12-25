# Infrastructure (Terraform)

The production infrastructure for both regions ([ADR 0015](../../docs/adr/0015-launch-hardening.md) section 9). CI runs `terraform fmt -check` and `terraform validate` on every stack. **The apply is an operator action with production credentials** ([runbook](../../docs/runbooks/production-apply.md)). It is never run from a developer machine or by an assistant.

| Stack              | What it holds                                                                                                                          | AWS region                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| `stacks/status`    | The public status page (S3 and CloudFront), apart from everything else                                                                 | us-east-1                 |
| `stacks/global`    | Control plane, auth edge, global database, web and admin sites (CloudFront, WAF), support inbound email (optional)                     | ap-south-1 (+ us-east-1)  |
| `stacks/region-in` | India data plane: shared and dedicated PostgreSQL (backups copied to Hyderabad), Valkey, S3, ECS API, workers, migration task, LiveKit | ap-south-1 (+ ap-south-2) |
| `stacks/region-us` | US data plane, same shape (backups copied to us-east-1)                                                                                | us-west-2 (+ us-east-1)   |

Modules:

- `modules/region`: VPC, KMS, RDS (Multi-AZ in production, PITR 14 days, forced TLS, backup replication), AWS Backup (daily, 30 days, copied), S3, Valkey, ECS (API, worker, one worker per dedicated database, migration task), ALB with WAF, autoscaling with peak windows, alarms; optionally live classes (`media.tf`: LiveKit SFU on EC2 behind a network load balancer, Track Egress and the media worker on ECS)
- `modules/control-plane`: the same for the control plane and auth edge, plus the web and admin sites (static exports) on S3 and CloudFront, with security headers, the address-rewrite function from `packages/static-site/cloudfront/` and a 404 page
- `modules/release`: ECR repositories (immutable tags, scan on push, replicated to other regions) and the GitHub OIDC role of `.github/workflows/release.yml`; set `release` in the global stack. Every image variable takes a digest only
- `modules/inbound-email`: SES receiving, the raw-message bucket and the Lambda from `packages/inbound-email`

Each stack has a `production.tfvars.example`. Copy it to `production.tfvars` (ignored by git) and fill in ARNs and image digests, never secret values. State lives in a per-stack S3 backend with locking, configured with `-backend-config` at init, so no account IDs are kept in git.

Not in Terraform, by design: secret values (Secrets Manager, referenced by ARN), certificates (ACM, passed in by ARN), DNS records, and custom-domain distributions for Enterprise tenants.

Images: `infra/docker/node-service.Dockerfile` (`--build-arg APP=api|worker|auth-edge|control-plane`, or `--target migrate`). The media worker has its own Dockerfile in `apps/media-worker`.
