# Security findings

One row per finding, from any source: the internal OWASP review ([owasp-review.md](owasp-review.md)), the external pen test ([pentest-scope.md](pentest-scope.md)), dependency audits or reports.

**Launch gate:** no finding of severity High or Critical may be Open. Severity uses CVSS 3.1 bands: Critical 9.0+, High 7.0–8.9, Medium 4.0–6.9, Low under 4.0.

| ID   | Source              | Severity | Title                                                                                                                                             | Status | Resolution                                                                                                                                                                                                                              |
| ---- | ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F-01 | OWASP review        | Low      | API answers advertised `X-Powered-By: Express` and lacked `nosniff`, framing and cache headers                                                    | Fixed  | `apps/api/src/infra/http-hardening.ts` on every route; `apps/api/test/health.test.ts`                                                                                                                                                   |
| F-02 | OWASP review        | Low      | Web and admin framing relied on `X-Frame-Options` only, with no CSP at all                                                                        | Fixed  | CSP `frame-ancestors 'none'; object-src 'none'; base-uri 'self'` in both Next configs and the CloudFront headers policy                                                                                                                 |
| F-03 | OWASP review        | Medium   | No script-restricting CSP on web and admin                                                                                                        | Fixed  | Static export with a per-page hashed `script-src` (`packages/static-site`, `eds-site-csp`); `e2e/csp.spec.ts` proves pages hydrate with no violation and injected script, handlers and foreign scripts are blocked. ADR 0015 section 13 |
| F-04 | OWASP review        | Medium   | Production containers would not have started: Terraform did not set `COOKIE_SECURE`, which the apps require outside development                   | Fixed  | `COOKIE_SECURE = "true"` in the region and control-plane task environments                                                                                                                                                              |
| F-05 | OWASP review        | Low      | No automated dependency-update bot                                                                                                                | Fixed  | `.github/dependabot.yml`: weekly npm, Actions, Docker and Terraform updates, each through the full CI                                                                                                                                   |
| F-06 | OWASP review        | Low      | Container images are not signed and carry no provenance                                                                                           | Fixed  | `.github/workflows/release.yml` signs every digest (Sigstore) with provenance and an SBOM; ECR tags immutable (`modules/release`); Terraform accepts digests only; `cosign verify` before apply (production-apply runbook)              |
| F-07 | Phase 13 completion | Medium   | Web and admin were hosted as static files, but neither app was exported statically and nothing uploaded them: production would have served no app | Fixed  | `output: 'export'`, CloudFront rewrite function and 404 page, release workflow upload (ADR 0015 section 13)                                                                                                                             |
| —    | External pen test   | —        | _Not yet run._                                                                                                                                    | —      | Add one row per reported finding, with the tester's id.                                                                                                                                                                                 |

## Dependency audit

| Date       | Command                                | Result                   |
| ---------- | -------------------------------------- | ------------------------ |
| 2026-12-25 | `pnpm audit --prod --audit-level high` | No known vulnerabilities |

## How to handle a finding

1. Add a row with the next id, the source and the reporter's severity. Never lower a tester's severity without a written reason in the row.
2. A High or Critical finding gets an owner the same day and blocks launch, or the next release if already live.
3. A fix needs a test that fails without it. Link the change in Resolution.
4. Ask the tester to retest High and Critical fixes; mark the row Fixed only after the retest passes.
