# ADR 0015: Launch hardening

- Status: accepted (2026-12-25, Phase 13 gate; section 13 added after the gate)
- Date: 2026-12-25
- Plan reference: IMPLEMENTATION_PLAN Phase 13, D11; draft "Non-functional requirements", "Developer team setup"

## Context

Phase 13 makes the platform ready to launch. Its scope lists twelve items. Some are code, some are infrastructure, and some can only be done by people outside this repository:

| Item                                         | Who can finish it                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------- |
| Third-party penetration test and fixes       | An external tester; the repository prepares the scope and fixes findings     |
| OWASP review                                 | The repository (review document and automated checks)                        |
| Load tests for results, fee and payroll days | The repository (harness and local numbers); staging for production figures   |
| DR drill (PITR, per-tenant restore)          | The repository (tooling and a scripted drill); the cloud drill by operators  |
| Zero-downtime deploy verification            | The repository                                                               |
| DPA, FERPA school-official, SOPIPA, privacy  | Drafts here; counsel must approve them before use                            |
| Enterprise dedicated placement               | The repository                                                               |
| Custom domains                               | The repository, plus DNS, certificates and a CDN distribution at deploy time |
| Enterprise API keys                          | The repository                                                               |
| Production Terraform apply in both regions   | An operator with cloud credentials; the repository holds the code            |
| Status page live                             | The repository builds it; hosting it is a deploy step                        |
| On-call rota and runbooks                    | Runbooks here; the rota needs named people                                   |

The exit criteria ("no open high or critical pen-test findings", "the go-live checklist is signed off") therefore cannot be met inside the repository alone. This ADR says what the repository delivers for each item and what remains for people.

The targets come from the draft: pages under 2 s at p95; attendance save under 1 s; result publishing and payroll for 5,000 people as background jobs; 99.9% monthly uptime; zero-downtime deploys; PITR with RPO 15 minutes and RTO 4 hours; daily snapshots kept 30 days; a restore drill every quarter.

This version records the design as built. Where it differs from the plan written at the start of the phase, the difference and the reason are given.

## Decision

### 1. Enterprise API keys

An Enterprise tenant (plan feature `api_access`) can create API keys for its own integrations.

- **A key is a principal, like a device (ADR 0014).** The header is `Authorization: Bearer eak_<8>_<43>` with `X-Tenant-Id`. Only a SHA-256 hash and the 8-character prefix are stored. The key is shown once, at creation or rotation.
- **A key holds one role at one scope.** The tenant picks an existing role (a template or a custom role) and a scope (the tenant, or one branch). The key's grants are that role's permissions at that scope, so authorisation runs the same code as for a person. A key never holds self or linked-children scope.
- **Some permissions are never a key's** (`API_KEY_EXCLUDED` in the permission catalogue): managing roles, members, keys, devices, branches, the organisation's settings and billing, privacy requests, and the second, human step of each maker-checker action (payout, marks, concession and refund approval, running payroll). These are dropped from whatever role the key holds. Creating a key previews both lists, so the tenant sees what the key may and may not do. _Plan change:_ the plan refused roles holding sensitive permissions. Dropping them is more useful, since most real roles hold at least one, and it is just as safe.
- **Every request goes through `PipelineGuard`.** Plan entitlement, subscription state, permission and scope apply as usual. A key is never MFA-gated. Routes opt out with `@NoApiKey()`. Sign-in, sessions, MFA, settings, legal acceptance and key management refuse keys (`not_for_api_keys`).
- **Expiry and limits.** A key has an optional expiry (at most one year) and an optional IP allowlist (up to 20 CIDRs). Each key has its own rate limit (`API_KEY_RATE_PER_MINUTE`, default 600), separate from people's.
- **Audit.** Entries record `actor_type = 'api_key'`, the key id and its name. Last use (time and IP) is recorded at most once a minute.
- **Management** is at `/settings/api-keys`, under a new sensitive permission `api_keys.manage` (org owner only by default). Keys can be rotated or revoked at once.

### 2. Enterprise dedicated placement: a dedicated database, not a dedicated schema

D11 put a placement field in the directory with three values: `shared`, `dedicated_schema` and `dedicated_db`. Phase 13 builds `dedicated_db` and does not build `dedicated_schema`.

- **Why not a dedicated schema.** Every query in the code names its schema (`app.student`), and RLS already confines each request to one tenant's rows in the shared schema. A schema per tenant would need every query rewritten to use a search path, and it would give no isolation beyond what RLS gives: same database, same backups, same noisy neighbours. The draft asks for "dedicated schema **or** database". A dedicated database gives what Enterprise buyers actually ask for: physically separate storage, separate backups and restore, and no shared connection pool.
- **What a dedicated database is.** It is a PostgreSQL database, on the regional instance or on its own (`dedicated_databases` in the region's Terraform). It holds the full regional schema, migrated with the same migrations, in the tenant's region, so residency holds. It holds that tenant's rows only.
- **Routing.** A new shared table `app.tenant_route` (tenant id, `database_key`, `maintenance`, custom domain) says where each tenant lives. It is routing data, never copied, readable only by the auth role. `TenantPools` in the API keeps one connection pool pair per database (`DEDICATED_DATABASES`) and caches each route for 30 seconds. Everything that opens a tenant transaction goes through it: `TenantDb`, authorisation, device and API-key sign-in, the resolver and the data jobs. Clocks and sweepers ask each pool for its tenants with work, and keep only the tenants routed to that pool. Each database has its own data-job queue (`data-jobs-<key>`), served by a worker started with `DATABASE_KEY`.
- **Identity stays regional.** Credentials, sessions and MFA stay in the shared regional database (ADR 0003). The dedicated database holds copies of only what tenant rows point to: the tenant's `app.tenant` row, and the `identity.user_account` profiles (name, email, phone) of its members, without password hashes or factors. The API mirrors a profile into the tenant's database when a member is added, and refreshes it when the person changes their email or phone. The tenant switcher reads memberships from every database.
- **Maintenance mode.** While a tenant is moved or restored, its route is in maintenance. Its transactions run `READ ONLY`, so reads work and writes answer 503 `tenant_maintenance`.
- **Moving a tenant.** `pnpm tenant:move` refuses unless both databases are on the same migration. It shows a dry run (rows per table), then:
  1. turns maintenance on and waits out the route cache (35 s)
  2. copies the rows in one read-only `REPEATABLE READ` snapshot, writing with triggers and foreign keys deferred (`session_replication_role = replica`)
  3. compares row counts and an md5 digest of every row, per table
  4. switches the route and turns maintenance off
  5. purges the source copy, keeping only the `app.tenant` row, which the directory still references (`--purge-source`)

  Any failure turns maintenance off and leaves the route where it was. _Plan change:_ the plan said "in foreign-key order". Copying with constraints deferred and then checking every row needs no order, and it does not break when a migration adds a table.

### 3. Custom domains

- **Where it is recorded.** `app.tenant_route` holds the domain, its verification token and when it was verified. One domain belongs to one tenant per region. Definer functions are the only writers.
- **Verification.** The org owner enters the domain at `/settings/domain`. The platform shows a TXT record (`_edusaas.<domain>` = `edusaas-verify=<token>`) and a CNAME target (`CUSTOM_DOMAIN_TARGET`, by default `custom.<base domain>`). Verification looks up the TXT record; only a verified domain is served. Our own domains and IP addresses are refused.
- **Serving.** The tenant resolver accepts a verified custom domain as the Host. A custom domain needs its own certificate (ACM, DNS-validated) and an alternate name on a CDN distribution, which the deploy pipeline adds. They are **not** in this phase's Terraform, because each one depends on the school's DNS. The runbook gives the steps. Until then, a verified domain is recorded but not served, and the tenant keeps `<subdomain>.<base domain>`.

### 4. Backup, point-in-time recovery and per-tenant restore

- **Cluster level (Terraform).** Production RDS instances are Multi-AZ, with a 14-day PITR window and automated backups replicated to the backup region (Hyderabad for India, us-east-1 for the US). AWS Backup takes a daily snapshot, keeps it 30 days and copies it to the backup region. RDS ships WAL to S3 every five minutes, which bounds the RPO well under 15 minutes.
- **Per-tenant restore.** Operators restore the instance to the chosen time as a new instance. `pnpm tenant:restore` then replaces one tenant's live rows with the restored ones, using the same copy engine as a move. It first shows the differences per table. It never touches other tenants, identity or the `app.tenant` row (unless asked).
- **The drill is scripted.** `pnpm dr:drill` runs a real PostgreSQL 18 with WAL archiving. Scenario A takes a base backup, writes data, deletes one tenant's rows, recovers a copy to a target time just before the deletion, and restores the tenant from it. Scenario B writes continuously, kills the primary, and recovers from the base backup and the archive; it measures RPO (last archived write) and RTO (kill to serving). The local result (2026-12-25, `docs/operations/drills/`): every deleted row back with none after the target, RPO 14 s, RTO 8 s. The quarterly cloud drill follows `docs/runbooks/disaster-recovery.md`.

### 5. Load tests for the peak days

`tests/integration/load` holds a closed-loop load runner on `fetch`, with exact percentiles. It starts the real API and worker against PostgreSQL seeded with 5,000 students in 125 sections and 5,000 staff. `pnpm test:load` runs four scenarios and fails if a target is missed:

- **Results day:** parents reading published results.
- **Attendance:** teachers saving registers at the same moment.
- **Fee deadline:** 5,000 invoices generated, then parents paying at the deadline.
- **Payroll day:** a 5,000-person run as a background job, with reads during it.

_Plan change:_ the plan named autocannon. A small runner reads response bodies, keeps idempotency keys per request and reports failures with samples, which autocannon does not do. Numbers from a laptop are not production numbers. `pnpm test:load:staging` (`load/staging.load.ts`) runs the same scenarios against a deployed region over HTTPS only: it signs in with an Enterprise API key of a load tenant, seeds that tenant through the public API once, and refuses to run unless `LOAD_CONFIRM=staging`. Payroll is left out there, because no API key may run payroll. One key stands in for hundreds of sessions, so staging raises `API_KEY_RATE_PER_MINUTE` for the run.

### 6. Zero-downtime deploys

- **Expand, then contract.** A release may add tables, nullable columns, columns with defaults, indexes created concurrently, and constraints added `NOT VALID` then validated. It may not drop or rename a column or table, change a type, or tighten a column, while the previous release still runs. The contract step ships in a later release. `pnpm migrations:lint` enforces this in CI for every migration after the launch baseline, with an `// migrations-lint: allow <rule>` marker that review must approve.
- **Draining.** On SIGTERM the API answers `/health/ready` with 503 (`draining`), keeps serving for `SHUTDOWN_DRAIN_SECONDS` (default 15) so the load balancer stops sending traffic, asks clients to close keep-alive connections, waits for requests in flight, then closes. A test sends requests across a shutdown and checks that none fails. The ALB deregistration delay (30 s) and the ECS stop timeout are set above the drain time.
- **Rolling deploys** on ECS keep 100% healthy capacity (minimum 100%, maximum 200%) with a circuit breaker that rolls back. Migrations run first as a one-off ECS task (`migrate` image), which migrates the shared database and then every dedicated one. The release pipeline waits for it to exit 0 before it updates the services.

### 7. Security review

- **OWASP.** `docs/security/owasp-review.md` maps each OWASP Top 10 (2021) category to the controls in the code and the tests that prove them, and lists what is open.
- **Fixed in the review:** API answers now carry `nosniff`, framing denial, `no-store` by default and no `X-Powered-By`. The web and admin sites gained a partial CSP. Production tasks set `COOKIE_SECURE`, without which they would not have started. A script-restricting CSP followed after the gate (section 13).
- **Automated checks in CI:** a dependency audit (`pnpm audit --prod`; high and critical fail the build), the migration lint, the cross-tenant suite (every tenant route, discovered from the code), and the RLS coverage check.
- **Pen test.** `docs/security/pentest-scope.md` gives the scope, rules of engagement and environment for the external tester. Findings go to `docs/security/findings.md`. The launch gate is no open high or critical finding.

### 8. Legal terms and privacy notices

Drafts for counsel, each marked "Draft for legal review", are in `apps/web/public/legal/`:

- the Data Processing Agreement (DPDP Act 2023: the school is the data fiduciary and we are its processor)
- the US student-privacy terms (FERPA school official, COPPA school consent, SOPIPA, CCPA service provider)
- the privacy notices for India and the US

`app.legal_acceptance` records which version of each document a tenant accepted, when, by whom and from which IP. Rows are append-only. The org owner accepts at `/settings/legal`; the US terms apply only to US tenants. _Plan change:_ the plan locked a tenant out until it accepted a new version. That is built as a list of outstanding documents instead. Whether, and after what notice, to lock a school out of its own records is a contract decision for counsel, not something to hard-code before the terms are final.

### 9. Production infrastructure

The Terraform in `infra/terraform` holds:

- **Region module:** a VPC; KMS keys (region and backup region); RDS for the shared and any dedicated databases (Multi-AZ, PITR, forced TLS, backup replication); AWS Backup; S3 with versioning, encryption and lifecycle rules; Valkey (ElastiCache); ECS Fargate for the API and worker behind an ALB, with health checks on `/health/ready`, rolling deploys, autoscaling with scheduled peak windows, CloudWatch alarms and WAF (managed rules and a rate rule).
- **Control-plane module:** the same for the control plane and auth edge, plus S3 and CloudFront for the web and admin apps, with a us-east-1 WAF and security headers.
- **Per region, also:** a migration task definition, and one worker service per dedicated database (each takes only its own data-job queue).
- **Live classes (per region, optional):** the LiveKit SFU on EC2 nodes with host networking, behind a TLS network load balancer for signalling, sharing state through Valkey; Track Egress and the media worker on ECS. The API's LiveKit settings are wired from the same key secret. Real LiveKit, egress and ffmpeg have still never run (ADR 0012); staging is their first run (go-live checklist).
- **Images:** one Dockerfile for the Node services and the migration image (`infra/docker/node-service.Dockerfile`); CI builds every image on each change. The release workflow builds, signs and pushes them (section 13).
- **Logs:** the API writes one JSON line per request (method, route pattern, status, time, tenant id; no URLs, query strings or bodies) when `ACCESS_LOG=true`, which the tasks set. The runbooks' Logs Insights queries read it.
- **Stacks:** `global`, `region-in`, `region-us` and `status`, each with a `production.tfvars.example`.

Not in Terraform, by design: secret values (Secrets Manager entries are referenced by ARN), certificates (passed in as ARNs), DNS records, and custom-domain distributions.

CI runs `terraform fmt -check` and `terraform validate` on every stack; they have not run on a developer machine here. **The apply is an operator action with production credentials** (`docs/runbooks/production-apply.md`), and is never run from a developer machine or by an assistant.

### 10. Status page

`packages/status-page` renders `status/status.json` into one static HTML page with no JavaScript. The page shows component states and incidents, and every value is escaped. The `status` stack hosts it in its own S3 bucket and CloudFront distribution in us-east-1, with its own state, so an outage of the product does not take it down. The on-call engineer edits the JSON and publishes (`docs/runbooks/status-page.md`). _Plan change:_ the plan generated it every minute from the control plane's status API. A page that depends on the control plane being up fails at the moment it is needed most.

### 11. Operations

`docs/runbooks/` covers:

- production apply and deploys
- API down, slow API, API errors
- the database
- disaster recovery and restoring one tenant
- tenant moves
- the status page
- support inbound email

`docs/operations/on-call.md` defines the rota shape, severities, paging and handover between India and US hours. Names come from the team. `docs/operations/peak-events.md` lists the peak days and what to scale. `docs/operations/go-live-checklist.md` lists every launch condition with an owner and a sign-off column.

### 12. Support inbound email

ADR 0006 left the mail adapter for inbound support email to "the Phase 13 Terraform". It is built:

- SES receives mail for the support domain, scans it, and stores the raw message in S3 for 30 days.
- A Lambda (`packages/inbound-email`, no runtime dependencies beyond the AWS SDK in the Lambda runtime) parses it: sender, subject, message id, and plain text (or HTML reduced to text). It drops spam, viruses, auto-replies and bounces, and posts the provider-neutral signed body to `POST /v1/support-hooks/email`.
- Errors worth retrying make Lambda retry. The control plane now answers a repeated message id with the ticket it already reached, so retries and manual replays never duplicate a ticket.
- Terraform: `modules/inbound-email`, enabled by `inbound_email` in the global stack, in a region where SES receives mail. Which region processes support mail is a residency question for counsel (go-live checklist L7).

### 13. Static sites, script policy and signed releases (after the gate)

Completing the open items after the gate found a gap: Terraform served the web app and admin console as static files from S3, but neither app was built as a static export, and nothing uploaded them.

- **Static export.** Both apps build with `output: 'export'`. The one route with a path parameter (`/billing/invoices/[id]`) became `/billing/invoice?id=`, like every other detail page. A CloudFront Function maps clean addresses to the exported files (`/fees` to `fees.html`), and missing keys show `404.html`. `sw.js` bypasses the cache, and the admin console sends `X-Robots-Tag: noindex`. `@edusaas/static-site` serves the export locally the same way: it runs the very CloudFront Function file and sends the same headers. Playwright tests the apps through it.
- **Script policy (F-03).** A static page cannot carry a per-request nonce. After each build, `eds-site-csp` hashes every inline script Next.js wrote into each page and adds `<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'sha256-…'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'">`. Nothing else runs: no other origin, no injected inline script, no `eval`, no event-handler attributes. The build fails if a page has script a hash cannot allow. Zod runs jitless in the browser so that its `Function` probe is not reported. The CDN header keeps `frame-ancestors`, which a `<meta>` cannot express. A Playwright suite checks that pages hydrate with no violation, and that injected script, handlers and foreign scripts are blocked.
- **Dependency updates (F-05).** Dependabot opens weekly grouped PRs for npm, Actions, Docker and Terraform, and each goes through the full CI.
- **Signed releases (F-06).** `modules/release` (global stack) holds the ECR repositories (immutable tags, scan on push, copied to the backup and US regions for a region loss) and a role for the release workflow, which only jobs in the protected `production` environment can assume through GitHub OIDC. `.github/workflows/release.yml` re-runs CI, then:
  - builds each image once, with provenance and an SBOM
  - signs the digest with Sigstore (keyless)
  - uploads the static sites, never deleting old hashed assets
  - lists the digests

  Terraform rejects any image not pinned by digest, and the runbook verifies each signature with `cosign verify` before a digest goes into a tfvars file.

## Consequences

- **The exit criteria cannot be signed off inside the repository.** The pen test, legal approval, production apply, rota and checklist sign-off need people. This phase hands over everything they need.
- **Every Enterprise tenant on a dedicated database is one more database** to migrate, back up and watch. Migrations must succeed on every database (`pnpm db:migrate dedicated`) before a release goes live.
- **The profile mirror is written by the API.** A profile edited directly in the database is not mirrored until the next change through the API.
- **A move or restore makes the tenant read-only for its duration**, about the copy time plus 35 seconds.
- **API keys widen the attack surface.** They are hashed, hold one role minus the excluded permissions, are rate limited and audited, and can be revoked at once.
- **Every new inline script in the web apps is hashed automatically, but event-handler attributes and `javascript:` URLs fail the build.** Third-party scripts from other origins need a deliberate policy change.
- **Custom domains need deploy-time steps** (certificate, CDN alternate name). Until they run, a verified domain is recorded but not served.
