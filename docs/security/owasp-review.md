# OWASP Top 10 review

- Scope: the API, worker, auth edge, control plane, web and admin apps, and the Terraform, as of 2026-12-25 (Phase 13)
- Method: a code review against OWASP Top 10 (2021), with each control traced to the test that proves it
- Reviewer: the development team. This is not a substitute for the external pen test ([pentest-scope.md](pentest-scope.md)).
- Findings: [findings.md](findings.md)

## A01 Broken access control

| Control                                                                                                                                                                                                                        | Evidence                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Row-level security with `FORCE` on every tenant table. The app connects as a non-owner role and sets `app.tenant_id` per transaction.                                                                                          | `packages/db/test/schema.test.ts` fails if any tenant table lacks the policy                   |
| One guard (`PipelineGuard`) runs entitlement, then permission, then scope on every route. Routes are deny-by-default: a route without a permission decorator is refused unless it is explicitly public, internal or no-tenant. | `apps/api/src/authz/pipeline.guard.ts`; phase test suites                                      |
| Cross-tenant attack suite: every tenant route, found from the code, is called with tenant A's ids by tenant B. Each answers 404, or a plan refusal made before any lookup.                                                     | `tests/integration/test/cross-tenant.test.ts`                                                  |
| Object ids are UUIDs; a record of another tenant is "not found", never "forbidden", so ids cannot be probed.                                                                                                                   | the same suite                                                                                 |
| Maker-checker on money and marks: approvals need a different person; API keys never hold the approving permissions (`API_KEY_EXCLUDED`).                                                                                       | `phase13.test.ts`, the fees and payroll phase tests                                            |
| Impersonation by platform staff is read-only, time-limited, audited, and refused on sensitive writes (`@NotDuringImpersonation`).                                                                                              | ADR 0004; `phase1.test.ts`                                                                     |
| Platform staff and tenant users are different principals on different hosts. Internal routes need a service token.                                                                                                             | `apps/api/test/health.test.ts`                                                                 |
| Dedicated databases: routing data (`app.tenant_route`) is readable only by the auth role and written only by definer functions.                                                                                                | `packages/db/migrations/region/2026_12_25_0010_tenant_routing.ts`; `phase13-placement.test.ts` |

## A02 Cryptographic failures

- TLS everywhere at the edge: CloudFront redirects to HTTPS with HSTS (two years, preload), and the ALB listens on HTTPS. RDS forces SSL (`rds.force_ssl`).
- Encryption at rest with KMS for RDS, Valkey, S3 and backups, in each region and its backup region, with key rotation on.
- Passwords use argon2id (19 MiB, 2 iterations, the OWASP baseline). MFA secrets are encrypted with AES-256-GCM (`MFA_ENCRYPTION_KEY`). Login identifiers in the global directory are peppered hashes (ADR 0003).
- Session tokens, device keys and API keys are random 256-bit values; only SHA-256 hashes are stored. Keys are shown once.
- Payment-gateway secrets are encrypted at rest (AES-256-GCM) and are never returned by the API.

## A03 Injection

- SQL goes through Kysely with bound parameters. Raw SQL uses the `sql` tag, which binds parameters. Identifiers that come from the catalogue (tenant copy) are quoted with `sql.id`/`sql.table`, and never come from a request.
- Every request body, query and parameter is parsed with Zod before use.
- XSS: React escapes by default. The four `dangerouslySetInnerHTML` uses all show Markdown rendered by the control plane with raw HTML off and a link allowlist (`https`, `mailto`, relative). The status page and legal pages are static, and every value on the status page is escaped (`packages/status-page/test`).
- Spreadsheet exports escape leading `= + - @` (formula injection).

## A04 Insecure design

- Threat model per phase in the ADRs (residency, cross-tenant access, money movement, minors' data).
- Money: ledger entries are append-only, payments are idempotent per key, and webhooks are verified against the raw body.
- Limits on bulk work (imports, payroll, results) are enforced by background jobs with per-tenant concurrency.

## A05 Security misconfiguration

- **API response headers** (fixed in this review, F-01): `nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store` by default, and no `X-Powered-By` (`apps/api/src/infra/http-hardening.ts`, `apps/api/test/health.test.ts`).
- **Web and admin**: HSTS, `nosniff`, `DENY` framing, a referrer policy and a CSP: `frame-ancestors`, `object-src` and `base-uri` from the CDN, and per page a `script-src` that allows only the site's own files and the page's inline scripts by hash (F-03, fixed; `e2e/csp.spec.ts`).
- CORS is an explicit origin list with credentials. Wildcards are never used.
- Startup validates the environment with Zod: secrets have minimum lengths, and staging and production refuse to start without secure cookies.
- Buckets block public access; the web buckets are read only through CloudFront origin access control.
- Errors return `{error:{code,message}}` with no stack trace; details go to error reporting.

## A06 Vulnerable and outdated components

- `pnpm audit --prod --audit-level high` runs in CI and fails the build. Result on 2026-12-25: no known vulnerabilities.
- Node 22 LTS and PostgreSQL 18; images are rebuilt on each release.
- Dependabot opens weekly update PRs for npm, Actions, Docker and Terraform (F-05, fixed).

## A07 Identification and authentication failures

- MFA (TOTP and WebAuthn) is required by roles marked `requiresMfa` (the org owner and other administrative templates); the guard answers `mfa_required` until the session has satisfied it. Platform staff always use MFA.
- Rate limits at the auth edge: sign-in 15 tries per identifier and 60 per IP in 15 minutes; OTP and MFA 30 per IP in 15 minutes; signup limited too. There is no hard account lockout, by design (it lets an attacker lock a teacher out); the per-identifier limit does the same job.
- Session cookies are `HttpOnly`, `Secure` (enforced at startup) and `SameSite=Lax`. Cookie-authenticated writes need the `x-eds-csrf` header.
- Sessions can be revoked individually or all at once; a password change revokes the others.
- Enterprise SSO through SAML and OIDC with signed assertions.

## A08 Software and data integrity failures

- Gateway webhooks are verified by signature on the raw body and deduplicated by event id.
- Cross-region assertions are signed (Ed25519) and short-lived.
- Migrations are linted for zero-downtime safety (`pnpm migrations:lint`) and must apply cleanly to every database.
- CI builds from the lockfile (`--frozen-lockfile`). Release images are signed with Sigstore, carry provenance and an SBOM, sit under immutable ECR tags, and are deployed by digest after `cosign verify` (F-06, fixed).

## A09 Security logging and monitoring failures

- Tenant audit log (who, what, when, from where), append-only for the app role. A separate platform audit log records staff actions.
- API keys and devices are logged as their own actor types.
- CloudWatch alarms on 5xx rate, latency, unhealthy hosts, database CPU and free storage, each paging on-call ([on-call.md](../operations/on-call.md)). WAF metrics and sampled requests are on.
- Error reporting with PII scrubbing.

## A10 Server-side request forgery

- No route fetches a URL supplied by a user or tenant. Outbound calls go to configured bases only: the control plane, the auth edge, payment gateways and message providers.
- Custom-domain verification does a DNS TXT lookup only, and makes no HTTP request to the domain.
- Tasks run in private subnets; outbound traffic leaves through the NAT gateway (S3 through a gateway endpoint).

## Not covered by this review

- Mobile clients (none yet).
- Business-logic abuse beyond what the phase tests cover: that is what the external pen test is for.
- Infrastructure that is not in the repository (DNS, the AWS account baseline, IAM for people).
