# Go-live checklist

Every condition for launch, with who signs it off. **Launch needs every row signed.** A row can be waived only by the named approver, in writing, with the reason in the row.

Status key: **Done** (in the repository, verified), **Ready** (prepared here, waiting for a person), **Open** (work remains).

## Security

| #   | Condition                                                                                       | Status | Owner            | Signed (name, date) |
| --- | ----------------------------------------------------------------------------------------------- | ------ | ---------------- | ------------------- |
| S1  | External pen test done on staging, scope as in [pentest-scope.md](../security/pentest-scope.md) | Ready  | Security lead    |                     |
| S2  | No open High or Critical finding in [findings.md](../security/findings.md), retests passed      | Ready  | Security lead    |                     |
| S3  | OWASP review accepted ([owasp-review.md](../security/owasp-review.md)); all its findings fixed  | Done   | Engineering lead |                     |
| S4  | `pnpm audit --prod` clean on the release commit                                                 | Done   | Engineering lead |                     |
| S5  | Cross-tenant suite green on the release commit                                                  | Done   | Engineering lead |                     |
| S6  | Production secrets created in Secrets Manager; none in tfvars, images or the repository         | Ready  | Operator         |                     |

## Reliability

| #   | Condition                                                                                                                                            | Status | Owner            | Signed |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------- | ------ |
| R1  | Local DR drill passes ([drills/](drills/))                                                                                                           | Done   | Engineering lead |        |
| R2  | Cloud restore drill on staging meets RPO 15 min and RTO 4 h, including a per-tenant restore                                                          | Ready  | Operator         |        |
| R3  | Local load suite passes ([load/](load/))                                                                                                             | Done   | Engineering lead |        |
| R4  | Load scenarios run against staging at production size (`pnpm test:load:staging`, [load/](load/)) and meet the targets; `api_min_tasks` set from them | Ready  | Engineering lead |        |
| R5  | Zero-downtime deploy checked on staging: a release under load with no failed requests                                                                | Ready  | Operator         |        |
| R6  | Migration task runs green in both regions; each dedicated database migrated                                                                          | Ready  | Operator         |        |
| R7  | Backups: AWS Backup jobs succeeding, copies present in the backup region                                                                             | Ready  | Operator         |        |
| R8  | ECR images replicated to the backup and US regions (`release.replica_regions`, global stack)                                                         | Ready  | Operator         |        |

## Infrastructure

| #   | Condition                                                                                                                                                              | Status | Owner            | Signed |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------------- | ------ |
| I1  | `terraform fmt` and `validate` pass in CI for every stack                                                                                                              | Ready  | Engineering lead |        |
| I2  | Container images build in CI (api, worker, auth-edge, control-plane, migrate)                                                                                          | Ready  | Engineering lead |        |
| I3  | Production apply of `status`, `global`, `region-in`, `region-us` ([production-apply.md](../runbooks/production-apply.md))                                              | Ready  | Operator         |        |
| I4  | DNS: app, admin, API per region, auth edge, status; certificates valid and auto-renewing                                                                               | Ready  | Operator         |        |
| I5  | WAF rules in block mode after a week in count mode on staging with no false positives                                                                                  | Ready  | Operator         |        |
| I6  | Alarms reach the paging tool (send a test alarm from each region)                                                                                                      | Ready  | On-call lead     |        |
| I7  | Uptime checks from outside AWS on each region's `/health`, the auth edge and the web app                                                                               | Open   | On-call lead     |        |
| I8  | Live classes on staging: a real class through the SFU, recorded by egress, encoded and QC-checked by the media worker (first run of real LiveKit and ffmpeg, ADR 0012) | Open   | Engineering lead |        |
| I9  | Releases signed: the release workflow ran on the release commit, and every digest in the tfvars passed `cosign verify`                                                 | Ready  | Operator         |        |
| I10 | Web and admin exported with their script policy and uploaded by the release workflow; `app.` and `admin.` load with no CSP violation                                   | Ready  | Operator         |        |

## Operations

| #   | Condition                                                                      | Status | Owner        | Signed |
| --- | ------------------------------------------------------------------------------ | ------ | ------------ | ------ |
| O1  | On-call rota has names, at least four people ([on-call.md](on-call.md))        | Open   | On-call lead |        |
| O2  | Every runbook walked through once on staging by someone who did not write it   | Ready  | On-call lead |        |
| O3  | Status page live at `status.<base domain>` and published once from the runbook | Ready  | On-call lead |        |
| O4  | Peak events for the first term in the calendar and in `peak_windows`           | Ready  | On-call lead |        |
| O5  | Support desk staffed, with escalation to on-call                               | Ready  | Support lead |        |

## Legal and privacy

| #   | Condition                                                                                 | Status | Owner               | Signed |
| --- | ----------------------------------------------------------------------------------------- | ------ | ------------------- | ------ |
| L1  | DPA approved by counsel (India, DPDP Act 2023)                                            | Ready  | Counsel             |        |
| L2  | US student-privacy terms approved (FERPA, COPPA, SOPIPA, CCPA)                            | Ready  | Counsel             |        |
| L3  | Privacy notices for India and the US approved and published                               | Ready  | Counsel             |        |
| L4  | "Draft for legal review" banners removed, and document versions set to the approval date  | Open   | Engineering lead    |        |
| L5  | Decision on locking out tenants that have not accepted a new version (ADR 0015 section 8) | Open   | Counsel and product |        |
| L6  | Breach-notification process agreed (who tells whom, deadlines per law)                    | Open   | Counsel             |        |
| L7  | US billing contacts held in the India control plane confirmed acceptable (plan Q9)        | Open   | Counsel             |        |
| L8  | Canteen wallet confirmed as closed-system stored value in India and the US (plan Q14)     | Open   | Counsel             |        |

## Product

| #   | Condition                                                                          | Status | Owner   | Signed |
| --- | ---------------------------------------------------------------------------------- | ------ | ------- | ------ |
| P1  | Every phase gate approved (0–13; Phase 13 on 2026-12-25)                           | Done   | Product |        |
| P2  | Payment gateways in live mode, with a real small payment and refund in each region | Open   | Finance |        |
| P3  | Messaging providers (SMS, WhatsApp, email) approved templates and sender IDs       | Open   | Product |        |

## Final sign-off

| Role             | Name | Date | Signature |
| ---------------- | ---- | ---- | --------- |
| Engineering lead |      |      |           |
| Security lead    |      |      |           |
| Product owner    |      |      |           |
| Counsel          |      |      |           |
