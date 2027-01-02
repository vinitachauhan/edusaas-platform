# EduSaaS Platform — Architecture & Implementation Plan

Version 1.11 · 2027-01-02 · Status: **Phases 0–13 built and approved (Phase 13 on 2026-12-25). Phase 14 (canteen) built; waiting for approval at its gate.** Launch needs the people-owned items in the go-live checklist. Suggested answers to Q1–Q13 and D4 accepted at the Phase 1 go-ahead. Identity and authorization rules: [ADR 0003](../adr/0003-identity-federation-and-authorization.md). Toolchain deviations: [ADR 0001](../adr/0001-monorepo-and-toolchain.md); PostgreSQL 18 instead of 16: [ADR 0002](../adr/0002-tenant-isolation-rls.md).
Source: _EduSaaS Platform — Requirements & Architecture Draft v0.1_ (2026-12-07).

How to use this document:

1. Answer the **decisions** in §2 (technical) and the **open questions** in §3 (product, legal and business).
2. Approve **Phase 0** (§7). Work then goes one phase at a time, and each phase ends at an approval gate with a demo plus its exit criteria.

---

## 1. Summary

- **Shape:** a TypeScript monorepo with one **modular-monolith API** (NestJS), a **worker** process for background jobs, two Next.js apps (the **tenant app**, a PWA, and the **Admin console**) and a **media stack** (LiveKit and FFmpeg workers).
- **Topology:** one **global control plane** (tenant directory, plans, billing, platform staff, support desk, platform audit) and **regional data planes** (India: ap-south-1; US: us-west-2), each with its own PostgreSQL, Redis, object storage and SFU. All tenant data stays in its region.
- **Isolation:** a `tenant_id` on every tenant row, PostgreSQL **RLS with FORCE** on every tenant table, the app connecting as a non-owner role, and `SET LOCAL app.tenant_id` in every transaction. CI fails if any tenant table lacks a policy, and a cross-tenant attack suite runs on every PR.
- **Authorisation:** every request passes **entitlement → permission → scope**, in that order (draft Flow 3), in one shared guard used by both apps and the API.
- **Build order:** 13 gated phases that map to the draft's stages A, B and C. Bypass fee collection ships before platform collection, which waits behind the legal check.

---

## 2. Technical decisions needing approval

My recommendation is listed first for each. Where I differ from the draft's suggested stack, the reason is given.

| #   | Decision                                   | Recommendation                                                                                                                                                                                                                                                                                                         | Alternatives and why not                                                                                                                                                                                       |
| --- | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Backend framework                          | **NestJS (TypeScript)**                                                                                                                                                                                                                                                                                                | Django: mature, but it adds a second language. The draft's own reason for Next.js is "one language across the stack".                                                                                          |
| D2  | Data access and migrations                 | **Kysely** (typed SQL) + **Kysely Migrator** (up/down migrations) + `kysely-codegen`                                                                                                                                                                                                                                   | Prisma: per-transaction `SET LOCAL` for RLS is awkward, and it pools connections poorly with session state. Drizzle: no down-migrations, but the draft requires reversible migrations. TypeORM: weaker typing. |
| D3  | Auth                                       | **In-house auth module in NestJS** on vetted libraries: argon2id passwords, TOTP + WebAuthn MFA, SMS/WhatsApp OTP for parents, Google/Microsoft OIDC for staff, SAML/OIDC SSO for Enterprise tenants                                                                                                                   | Keycloak: heavy to run in two regions, and a poor fit for "one person, many tenant memberships". Auth0: per-MAU cost at parent/student scale, plus residency constraints.                                      |
| D4  | One login across tenants vs data residency | **Regional identities, federated at a global auth edge** (`auth.<domain>`). The global directory stores only a _hash_ of each login identifier → home region(s). A person with memberships in both regions has one linked account per region, and the tenant switcher spans regions through short-lived signed tokens. | A single global user table: simpler, but it moves Indian minors' phone numbers and emails to the US (or the reverse), which breaks the residency rule.                                                         |
| D5  | Control-plane region                       | **India (ap-south-1)**. It holds no student or academic data, only tenant metadata, billing contacts, invoices, platform staff and tickets. Ticket attachments and impersonation views are stored and served from the tenant's region.                                                                                 | Splitting the control plane per region doubles the Admin console's complexity. **Legal needs to confirm** that US billing contacts may sit in India (§3, Q9).                                                  |
| D6  | SFU                                        | **LiveKit (self-hosted)**: built-in simulcast, per-track **Track Egress** for separate recording, data channels for whiteboard strokes, horizontal scaling, web SDK                                                                                                                                                    | mediasoup: a lower-level library, so we would build signalling, recording and scaling ourselves.                                                                                                               |
| D7  | Compute                                    | **AWS ECS Fargate** for API, web and workers; **EC2** (host networking, UDP) for LiveKit; **GPU (or CPU-optimised) spot instances** for AV1 encoding; Terraform                                                                                                                                                        | Kubernetes: more control, but more ops than an early team needs. We can move later because the services are containerised.                                                                                     |
| D8  | Repo tooling                               | **pnpm workspaces + Turborepo**; Vitest; Playwright for E2E; OpenAPI-generated typed client                                                                                                                                                                                                                            | Nx: heavier.                                                                                                                                                                                                   |
| D9  | India payment gateway                      | **Razorpay**: Subscriptions, UPI AutoPay, Route (split settlement) and RazorpayX (payouts) cover every flow in the draft                                                                                                                                                                                               | Cashfree: viable, but we would need equivalents for both Route and payouts.                                                                                                                                    |
| D10 | Ledger model                               | **Double-entry ledger**: integer minor units, currency on every entry, idempotency keys on every webhook and command, immutable entries (corrections by reversal)                                                                                                                                                      | A single-entry table makes balance-never-negative and reconciliation error-prone.                                                                                                                              |
| D11 | Database layout per region                 | **One PostgreSQL cluster per region** (RDS, Multi-AZ, PITR). Shared schema + RLS by default. A **tenant placement** field (`shared` / `dedicated_schema` / `dedicated_db`) is in the directory from day one; the Enterprise dedicated option is built in Phase 13.                                                     | Schema-per-tenant for everyone does not scale to thousands of small tutors.                                                                                                                                    |
| D12 | Async jobs                                 | **BullMQ on Redis**: one queue per job family (imports, report cards, messaging, metering, encoding, payroll) with an outbox table for reliable event publishing                                                                                                                                                       | —                                                                                                                                                                                                              |
| D13 | Search                                     | PostgreSQL full-text first (as the draft says)                                                                                                                                                                                                                                                                         | —                                                                                                                                                                                                              |

### Monorepo layout (proposed)

```
apps/
  api/            NestJS modular monolith (one deployable per region)
  worker/         NestJS BullMQ consumers (same codebase, different entrypoint)
  web/            Next.js tenant app + PWA (service worker, offline attendance)
  admin/          Next.js Admin console (admin.<domain>; global)
  auth-edge/      Global login router + identifier directory (D4)
  media-worker/   FFmpeg/SVT-AV1/VMAF encode and QC jobs
packages/
  db/             Kysely schema types, migrations, RLS policy helpers, seed data
  permissions/    Permission catalogue (code), role templates per org type
  entitlements/   Plan/add-on/state → allowed modules and actions
  domain/         Shared types, money and currency, time and timezone utilities
  i18n/           Translation files (English at launch)
  ui/             Shared design system (WCAG 2.1 AA)
  api-client/     Generated typed client
  config/         ESLint, TS and test configs
infra/            Terraform: global, region-in, region-us
docs/             Architecture, ADRs, runbooks, flows
```

Module boundaries inside `apps/api` follow the draft's modules (org, people, timetable, attendance, assessment, results, fees, ledger, comms, lms, ops, reports, hr, payroll, transport, hostel, library, live). Modules talk to each other only through public service interfaces and domain events, and lint rules enforce that, so any module can be split out later.

---

## 3. Gaps and contradictions in the draft (product, legal and business answers needed)

| #   | Issue                                                                                                                                                                                           | Why it matters                                                                     | My suggested answer                                                                                                                                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q1  | **"Active student" is undefined.**                                                                                                                                                              | It drives price, slab and over-limit prompts.                                      | A student with an active enrolment in the current academic year. Bill on the count at invoice date. Prompt an upgrade after 7 consecutive nights over the slab. |
| Q2  | **Plan limits vs slabs overlap.** Growth allows up to 3,000 students; the 2,001–5,000 slab crosses it.                                                                                          | Which one governs a 3,500-student school?                                          | The plan caps features _and_ maximum students. Crossing a plan cap requires an upgrade; crossing a slab only changes the price.                                 |
| Q3  | **What can a `read_only` tenant do?**                                                                                                                                                           | Parents paying overdue fees during the tenant's own dunning matters for cash flow. | Reads, exports, parent fee payments and logins are allowed. Staff writes are blocked.                                                                           |
| Q4  | **FX on mid-cycle upgrades.** The rate is locked per cycle, but proration creates a new charge.                                                                                                 | Billing correctness.                                                               | Prorate at the rate locked for the current cycle.                                                                                                               |
| Q5  | **Biometric/RFID devices and inventory are marked "(later)"** in modules 4 and 10, yet the scope says everything ships in v1, and stage C lists biometric.                                      | Scope.                                                                             | Ship both in stage C (Phase 12), as the roadmap says.                                                                                                           |
| Q6  | **Payroll-compliance and payroll-tax providers** are "decided" but not named (India and US). FX rate provider is not named.                                                                     | Phase 11 integration design.                                                       | Pick vendors before Phase 11 starts. FX: use the gateway's rates where available, and a rate API as fallback.                                                   |
| Q7  | **Which legal entity bills US tenants?** If an Indian entity bills them, the US invoices are exports of service (zero-rated GST under LUT); with a US subsidiary, Stripe Tax handles state tax. | Invoice templates, tax engine, gateway accounts.                                   | Business/legal decision; Phase 3 supports both.                                                                                                                 |
| Q8  | **Payment aggregator / money transmitter check** blocks platform collection mode and platform payouts.                                                                                          | Phase 8 schedule.                                                                  | Build bypass mode and the ledger first. Platform mode ships behind a feature flag that stays off until legal signs off.                                         |
| Q9  | **Control plane in India holding US billing contacts** (D5).                                                                                                                                    | FERPA/CCPA contracts with US schools sometimes require US-only storage.            | Legal to confirm. The fallback is a US control-plane replica for US tenants.                                                                                    |
| Q10 | **Verifiable parental consent (DPDP) and COPPA under-13 consent**: who collects it, the tenant or us?                                                                                           | Onboarding flows for students and parents.                                         | The tenant collects it as data fiduciary / school official. We provide the consent capture flow and its records.                                                |
| Q11 | **Video encoding cost.** CPU SVT-AV1 at good presets is slow; GPU AV1 (NVENC) is fast but slightly less efficient.                                                                              | Encoding cost vs storage saving.                                                   | Benchmark both in Phase 10 on real lectures before fixing the pipeline.                                                                                         |
| Q12 | **"Solo" includes "parent app"** but v1 has no native apps.                                                                                                                                     | Wording.                                                                           | Read it as the parent PWA.                                                                                                                                      |
| Q13 | **Support for US hours** (US-hours shift vs follow-the-sun).                                                                                                                                    | Hiring, not code.                                                                  | No code impact; SLA timers already use the tenant's timezone.                                                                                                   |

---

## 4. Target architecture

### 4.1 Request path (every client)

```
Client (web PWA | admin console | partner API)
  → CDN + WAF (per region) → Load balancer
  → API: tenant resolver (subdomain / custom domain / X-Tenant header for API keys)
         → authn (session or JWT, MFA state)
         → Flow 3 guard: entitlement → permission → scope
         → DB transaction: SET LOCAL app.tenant_id, app.user_id, app.actor_type
         → RLS enforces tenant_id at the database
  → audit/outbox written in the same transaction
```

### 4.2 Tenant isolation rules (release blockers)

- Every tenant table has `tenant_id uuid not null`, an RLS policy, and `FORCE ROW LEVEL SECURITY`. Composite foreign keys include `tenant_id`, so a row can never reference another tenant's row.
- The app's DB role has no `BYPASSRLS` and does not own tables. Migrations run as a separate owner role.
- A CI check queries the catalogue and fails the build if any table outside the `platform` schema lacks RLS.
- A cross-tenant test suite: for every API resource, tenant B's token tries to read, update and list tenant A's IDs and must get a 404, never a 403 (no existence leak).
- Background jobs carry `tenant_id` in the payload and open their transactions the same way as requests. Cross-tenant jobs (metering, dunning) run as a dedicated audited `system` actor.
- Object storage keys are prefixed with `region/tenant_id/`. Access is only through short-lived signed URLs issued after a permission check.

### 4.3 Authorisation model

- **Permission catalogue** lives in code (`packages/permissions`): `module.resource.action`, for example `attendance.mark`, `marks.publish`, `fees.refund`. Each permission declares which **scope types** it supports.
- **Roles** are per-tenant bundles of permissions, seeded from a template for the tenant's org type. The Org Owner can rename, disable and create roles.
- **Membership** = user × tenant. **Role assignment** = membership × role × scope. Scope types: `tenant`, `branch_set`, `branch`, `department`, `group` (section/batch), `subject_in_group`, `self`, `linked_children`.
- **Effective permissions** = the union of a user's role assignments, each limited to its scope (the draft's VP-who-teaches-Maths case). They are computed per request and cached in Redis per membership, and invalidated on change.
- **Delegated grants:** a Class Teacher can grant or revoke a ceiling-limited set of permissions to Class Representatives in their own section. Every grant is audit-logged.
- **Entitlements** (`packages/entitlements`): plan modules + add-ons + subscription state → allowed modules and allowed action classes (read/write/export). They are checked before permissions.
- **Platform roles** are a separate catalogue (`platform.*`) on a separate session type, and they are never valid on the tenant app. Staff reach tenant data only through impersonation or break-glass sessions.

### 4.4 Data model additions to the draft

The draft's §"Core data model" is adopted as-is, plus the following:

- `tenant_directory` (control plane): tenant_id, region, placement, subdomain, custom_domain, status.
- `identifier_directory` (auth edge): hmac(identifier) → home regions. It holds no plaintext.
- `membership_role_scope`: replaces a flat membership.roles column.
- `delegated_grant`; `consent_record` (DPDP/COPPA); `data_request`.
- `fx_rate` (date, pair, source, rate) and `price_quote` with the locked rate. `price_override_country`.
- `usage_snapshot` (nightly active-student and storage counts).
- `ledger_account`, `ledger_entry` (double-entry; D10), `idempotency_key`, `webhook_event` (raw event plus processing state).
- `outbox_event`; `job_run`.
- `grading_scheme_template` (board/country, JSON rules) with versioning, so editing a scheme never rewrites published results.
- `whiteboard_stroke_log` (object storage, indexed by session); `media_track.qc_status`, `media_track.delete_at`.

### 4.5 Subscription state machine

`trialing | complimentary → active → past_due → read_only → suspended → (archived) → deleted`, and `active → cancelled` (stays usable until the period ends, then follows the read_only path). A successful payment from any state before `deleted` moves the tenant to `active`. One table maps each state to allowed action classes, for example `read_only` → read, export, parent fee payment. Transitions run as scheduled jobs and are audit-logged.

### 4.6 Money handling

- Amounts are stored as integer minor units with ISO currency. The USD price list is the only list maintained by hand. A local price = USD × locked rate, then the country's rounding rule, unless a country override exists.
- Every invoice, quote and renewal stores the rate, its source and timestamp. Annual plans keep their rate for the year.
- The tenant ledger records fee payments in both modes and payouts in both modes. Platform payouts check `platform_balance ≥ amount` inside a serialisable transaction (the balance never goes negative). Deposits top up the balance.
- Webhooks are verified, stored raw, processed idempotently, and reconciled nightly against the gateway settlement reports.

### 4.7 Video pipeline (Phase 10)

LiveKit room → Track Egress per track (board/screen, camera, audio), with chat and whiteboard strokes captured over the data channel → raw tracks to hot storage → encode jobs (AV1 screen-content at low fps for screen and board camera, AV1/HEVC for the teacher camera, Opus 32–48 kbps for audio) → QC (VMAF + text sharpness on board frames) → on pass, delete raw, package as HLS/DASH, mark `delete_at = recorded + 90 days` (or longer if the retention add-on applies) → move to infrequent access after 14 days → warning at day 80 → delete. If QC fails, the raw file is kept and an alert fires.

### 4.8 Observability and operations

OpenTelemetry traces and metrics, structured logs with PII masked at the logger (a field-level denylist), Sentry, Grafana/Prometheus (or Datadog), per-tenant usage metrics, and LiveKit quality metrics. Environments: local (Docker Compose), dev, staging (anonymised data), production. Production deploys come only from `main` through GitHub Actions with migrations gated.

---

## 5. Cross-cutting rules applied in every phase

- Every interface string goes through `packages/i18n`.
- Times are stored in UTC and shown in the tenant's timezone (or the user's own override). Dates and numbers are formatted by tenant locale, and the week start comes from tenant settings.
- Every sensitive action writes an immutable audit entry (append-only table, hash-chained per tenant, no UPDATE/DELETE grants).
- Every large feature ships behind a feature flag.
- Every module has unit, API and cross-tenant tests. The UI is checked with axe for WCAG 2.1 AA.
- Tenant-specific behaviour comes from configuration only, never from forked code.

---

## 6. Phase overview

| Phase | Name                                                                                | Draft stage | Depends on         |
| ----- | ----------------------------------------------------------------------------------- | ----------- | ------------------ |
| 0     | Engineering foundation                                                              | A           | —                  |
| 1     | Identity, tenancy, RLS, RBAC core                                                   | A           | 0                  |
| 2     | Admin console core and platform governance                                          | A           | 1                  |
| 3     | Plans, entitlements, subscription billing, self-serve signup                        | A           | 2                  |
| 4     | Support desk, data requests, announcements, status page                             | A           | 2                  |
| 5     | Org setup and people                                                                | B           | 1, 3               |
| 6     | Timetable and attendance (incl. offline PWA)                                        | B           | 5                  |
| 7     | Assessment, grading templates, results and report cards                             | B           | 5                  |
| 8     | Fees, tenant ledger and payouts                                                     | B           | 5 (3 for gateways) |
| 9     | Communication, LMS, operations tasks, reports and dashboards, PWA hardening         | B           | 5–8                |
| 10    | Live classes and the video pipeline                                                 | C           | 6, 9               |
| 11    | HR, staff attendance and payroll                                                    | C           | 5, 8               |
| 12    | Transport, hostel, library and inventory, device and GPS integrations, Tally export | C           | 5, 8               |
| 13    | Launch hardening (pen test, load, DR drill, compliance, Enterprise dedicated DB)    | Launch      | all                |
| 14    | Canteen: menus, prepaid wallets, counter sales, pre-orders, allergy checks          | Added       | 5, 8, 12           |

Phases 4 and 5 can run in parallel with enough people, and so can phases 6, 7 and 8. Durations are for the team to estimate, as the draft says.

---

## 7. Phases in detail

### Phase 0: Engineering foundation

**Scope:** the monorepo (§2 layout), TypeScript strict, lint and format, Vitest, Playwright, Docker Compose (Postgres 16, Redis, MinIO, Mailpit, LiveKit dev), GitHub Actions (lint, typecheck, test, build, migration up/down check), Kysely Migrator wiring, the RLS catalogue check, i18n scaffold, UI kit skeleton, ADR template, Terraform skeleton for `global`, `region-in` and `region-us` (no apply yet), and `.env` handling with secrets kept out of git.
**Exit criteria:** `pnpm dev` starts every app locally; CI is green on a sample module; a sample migration runs up and down; the RLS check fails on a deliberately unprotected table.

### Phase 1: Identity, tenancy, RLS and RBAC core

**Scope:** `tenant_directory`, region routing and the tenant resolver; the users / membership / role / scope tables; the permission catalogue and org-type role templates (every default role in the draft); the Flow 3 guard; auth (password + OTP, sessions, MFA, device list, rate limits); the auth edge and identifier directory (D4) with the cross-region tenant switcher; delegated grants; the audit log (hash-chained); the cross-tenant test harness.
**Exit criteria:** two tenants in two regions are seeded; a parent with children in both sees a switcher; the cross-tenant suite passes; the VP+Maths-teacher union/scope test passes; a Class Rep grant and revoke is audited.
**Built (2026-12-23):** all five exit criteria are automated in `tests/integration` (multi-region suite and route-enumerating cross-tenant suite) and reproducible locally with `pnpm db:seed`. Changes from the draft and deferrals are listed in ADR 0003. Phase 1 is API only. The tenant sign-in, two-step setup and switcher screens were added to Phase 2 at the go-ahead.

### Phase 2: Admin console core and platform governance

**Scope:** `admin.<domain>` app; platform staff invites with mandatory MFA and Google/Microsoft SSO; the platform permission catalogue, the 8 default roles and a custom role builder; tenant list, search, create, suspend and reactivate; feature flags (per plan, org type, tenant, percentage); impersonation (ticket ref + reason + time box + banner + entry in the tenant's audit log + Support Lead approval); break-glass requests (Super Admin or SRE-lead approval, auto-expiry); the platform audit log viewer.
**Exit criteria:** a Support Agent cannot impersonate without approval; the session ends at the time limit; the tenant admin sees the session in their audit log; a Developer is blocked from tenant PII without break-glass.
**Added at the go-ahead:** tenant sign-in screens (password, one-time code, Google/Microsoft for tenant staff), two-step setup and use with passkeys (WebAuthn), authenticator apps and recovery codes, and the tenant switcher.

**Built (2026-12-23):**

- **Design:** [ADR 0004](../adr/0004-admin-console-and-platform-access.md).
- **Services:** the control plane (`apps/control-plane`, port 4400) behind the Admin console (`apps/admin`).
- **Exit criteria:** all four are automated in `tests/integration/test/phase2.test.ts`:
  - _does not let a Support Agent impersonate without approval_
  - _ends at the time limit_, plus the region's own hard end
  - _shows every session in the tenant admin's audit log_
  - _blocks a Developer from tenant personal data until someone else approves a grant_
- **Same suite (18 tests):** the escalation rule, keeping a last Super Admin, disabled staff losing access at once, Sales creating demo tenants only, flag evaluation reaching the region, break-glass expiry, and the platform audit chain.
- **Screens:** `e2e/phase2.spec.ts` covers them with axe checks on desktop and mobile Chromium, including a passkey second step on a virtual authenticator.
- **Not yet verified:**
  - Google/Microsoft sign-in has not been run against a real provider; it needs client IDs (see `.env.example`).
  - Staff SSO is limited to people already invited.

### Phase 3: Plans, entitlements, subscription billing and self-serve signup

**Scope:** plans, slabs and add-ons in USD, editable in the console; country price overrides and rounding rules; daily FX import with the rate locked per quote, invoice and renewal; the entitlements package; signup and provisioning (Flow 1) in one transaction; 21-day trial and complimentary grants; Razorpay (UPI AutoPay, card mandates, net banking) and Stripe (incl. Stripe Tax); GST invoices (GSTIN, place of supply, 18%), US invoices and credit notes; proration for upgrades, downgrades at renewal; dunning on day 1/3/7 by email/SMS/WhatsApp, then grace → read_only → suspended (Flow 2); coupons; nightly metering and over-slab prompts; the owner's billing page; MRR/ARR/churn/trial-conversion analytics in USD and INR.
**Exit criteria:** an India and a US tenant each sign up, trial, pay in INR and USD respectively, go through a simulated failed renewal → read_only → pay → active with no data loss; invoices validate against GST rules; FX rates are stored per invoice.

### Phase 4: Support desk, data requests, announcements and status page

**Scope:** tickets from the in-app widget, email and WhatsApp; queues, assignment, SLA timers in the tenant's timezone with business hours per plan/country/tenant (editable defaults from the draft's table, paused while waiting on the tenant); canned replies, internal notes, CSAT; tenant context panel (plan, users, recent errors from Sentry); L3 escalation to Jira/Linear with status sync; knowledge base; announcements (banner + email by segment); public status page; data export, deletion and DPDP requests with tracking.
**Exit criteria:** an SLA breach is detected correctly across timezones and holidays; an escalated ticket shows the linked issue's status; a full tenant export completes as a background job.

### Phase 5: Org setup and people

**Scope:** org-type structures through one `group` hierarchy with terminology maps (school, college, coaching, tuition, individual teacher / lite mode); branches, academic years, terms, holidays, working days; rooms, periods, bell schedules; bulk Excel/CSV import with validation and an error report (background job); student, staff and guardian profiles, sibling links, documents (signed URLs), promotion; admissions pipeline (enquiry → visit → test → offer → admitted); ID cards, TC and bonafide certificates from templates; consent capture (Q10).
**Exit criteria:** a 5,000-student import completes with an error report; the same screens read "Class 6 Section A" for a school and "JEE 2027 Morning Batch" for an institute.

### Phase 6: Timetable and attendance

**Scope:** class- and teacher-wise timetable with clash detection; substitutions; daily (Class Teacher) and per-period (Subject Teacher) attendance; statuses; QR/ID scan mode; offline marking in the PWA (IndexedDB queue, conflict rules) and sync (Flow 4); recording attachment by link or upload with "recording pending" (in-app recording arrives in Phase 10); lock times with approved edits and audit; instant absence alerts to parents.
**Exit criteria:** an attendance save takes under 1 s at p95; marking offline, then reconnecting, then syncing works with no duplicates; an edit after lock needs approval and is audited.

### Phase 7: Assessment, grading and results

**Scope:** exam terms, schedules, components and weights; marks entry with lock dates, HOD moderation and Principal approval (Flow 5); versioned grading templates for CBSE, ICSE, Indian state boards, US letter grades / 4.0 GPA / standards-based (California first) and college CGPA/credits; result computation as a background job; optional rank and percentile; report-card templates, remarks and sign-off; publish with an optional fee-dues hold; analytics; MCQ question bank, online tests and auto-grading (Growth plan and above, by entitlement).
**Exit criteria:** results for a 5,000-student school compute and generate report cards in the background; editing a published scheme does not change already-published results; post-lock edits are audited with old and new values.

**Built (2026-12-24):** all three exit criteria are automated in `tests/integration/test/phase7.test.ts`. On a development laptop, 5,000 students computed in about 5 s and their report cards were made and published in about 57 s, all in the background; both requests returned in under 2 s. Template bands are starting points to check against current board circulars. Report-card PDFs use Latin fonts for now. Fee-dues holds are set by hand until Phase 8 brings fee balances. Details: ADR 0009.

### Phase 8: Fees, tenant ledger and payouts

**Scope:** fee structures, instalments, fines, concessions, scholarships; double-entry tenant ledger; **bypass mode first** (tenant's own gateway via webhooks; cash, cheque and transfer entered by the Accountant); receipts, dues, reminders, daily collection and defaulter reports; expenses; Tally/Excel/CSV export; payouts recorded in bypass mode. **Behind a legal flag (Q8):** platform collection through Razorpay Route / Stripe Connect, platform payouts through RazorpayX / Stripe payouts, deposits, and the never-negative balance check.
**Exit criteria:** nightly reconciliation matches gateway settlement reports; payments in both modes show up identically in receipts and reports; a concurrent payout test never drives the balance negative.

**Built (2026-12-24):** all three exit criteria are automated in `tests/integration/test/phase8.test.ts`, against a simulated gateway that produces webhooks, settlement reports and payout outcomes. Reconciliation matches a day's settlement report and lists each difference. A bypass payment and a platform payment produce the same receipt layout and the same report rows. Five concurrent approvals, each worth 40% of the platform balance: two succeed, three are refused, and the balance never goes below zero. Platform mode stays behind the Q8 flag, which is off. The Razorpay and Stripe adapters follow their documentation but have not run against sandbox accounts. Receipt numbers are one series per organisation and financial year, not one per branch. Details: ADR 0010.

### Phase 9: Communication, LMS, operations, reports and PWA

**Scope:** notices by audience; teacher–parent chat with office hours and moderation; class posts by Class Reps; push, SMS (DLT templates in India), email (SES) and WhatsApp templates with a per-tenant credit balance and credit packs; event calendar, PTM scheduling; homework and assignments with submission and grading; study material and recordings library; service-team tasks with photos; visitor log; role dashboards; PDF/Excel reports and scheduled email reports; PWA install, push and low-bandwidth mode; WCAG pass.
**Exit criteria:** messaging credits are deducted correctly and stop at zero; dashboards load under 2 s at p95; the axe audit passes.

**Built (2026-12-24):** all three exit criteria are automated. `tests/integration/test/phase9.test.ts` covers credits: 25 concurrent sends against 7 credits take exactly 7 and stop at zero; failed sends are refunded; a purchase is applied once; a credit pack bought through billing arrives once. It also measures dashboard p95 at 87 ms (median 72 ms) with more than 5,000 students on a development laptop. `e2e/phase9.spec.ts` runs axe (WCAG 2.1 AA) and a reflow check on every new screen, on desktop and phone sizes. The SES, MSG91, Twilio and WhatsApp adapters follow their documentation but have not run against live accounts. Credits are organisation-wide; LMS and operations are Enterprise-only, as seeded; chat refreshes by polling; credit-pack prices are unset until the Super Admin sets them. Details: ADR 0011.

### Phase 10: Live classes and the video pipeline

**Scope:** LiveKit in both regions; rooms tied to timetable slots; a 1080p board/screen track at priority; simulcast camera; Opus with AEC/NS; network priority audio > board > camera; vector whiteboard; per-track egress; encoding, QC and raw deletion (§4.7); HLS/DASH player that recombines tracks with board zoom; storage tiers, 90-day retention, day-80 warning, the retention add-on; per-tenant storage metering; online-class auto-attendance; quality metrics; encoder benchmark (Q11).
**Exit criteria:** joining takes under 5 s at p95; a raw file is never deleted before QC passes; playback of the board is pixel-perfect from strokes; measured storage per lecture hour is reported against the target.

**Built (2026-12-24):** the exit criteria are covered as follows. `tests/integration/test/phase10.test.ts` shows that the database refuses to record a raw deletion before QC passes; a failed QC keeps the raw file and alerts. It also covers webhooks, per-track egress, auto-attendance, retention with the day-80 warning, and the storage report. It measures the API's share of joining at p95 15 ms. `e2e/phase10.spec.ts` draws on the live board and checks that playback rebuilds the same canvas pixel for pixel, on desktop and phone sizes, with axe on every new screen. The storage report shows measured bytes per lecture hour against the proposed 300 MB target. **Not yet measured:** real LiveKit media, egress and ffmpeg encoding have not run on the development machine (none is installed). End-to-end join time at p95, real storage per hour, and the encoder benchmark (Q11) wait for that run; the reporting for all three is in place. The phase also fixes a bug from earlier phases: the background sweepers' tenant lookups found no tenants under forced RLS. Details: ADR 0012.

### Phase 11: HR, staff attendance and payroll

**Scope:** staff check-in (geofence optional), shifts and late marks, manual entry; leave types, balances and approvals linked to substitutions; salary structures; integration with the Indian payroll-compliance provider (PF, ESI, PT, TDS) and the US payroll-tax provider (federal and state) (Q6); monthly payroll run as a background job; payslips; payouts through the ledger; documents and basic appraisals.
**Exit criteria:** a payroll run for 500 staff completes in the background; statutory figures match the provider; payouts land in the ledger.

**Built (2026-12-24):** `tests/integration/test/phase11.test.ts` runs a payroll for 501 staff as a background job (the request returns at once; the computation took about 0.2 s in process, in six provider calls of up to 100). It checks every payslip's statutory lines against the provider's rules recomputed independently, line for line. It shows that approval must come from someone other than the person who computed the run, that the accrual entry balances, and that paying lands one payout per payslip in the ledger, clearing net salaries payable against the bank. The database refuses a second live payslip per person and month, a second live payout per payslip, and any change to a final payslip. The test also covers check-in against a required geofence and shift, manual marks, leave balances and overlaps, the substitution hook, appraisals and contract expiry. `e2e/phase11.spec.ts` covers the new screens on desktop and phone sizes with axe. **Not yet against a real provider:** the vendors (Q6) were not named, so "figures match the provider" is shown against the simulated provider's reference rules, which are not filing-grade. A vendor adapter plugs into the same interface, and the same test then runs against its sandbox. Platform-mode salary payouts reuse the Phase 8 gateway path and webhooks; they are exercised only through the existing payout tests, not with a 500-payout run. Details: ADR 0013.

### Phase 12: Transport, hostel, library, inventory and integrations

**Scope:** routes, stops, vehicles, drivers, assignments and transport fees; a driver PWA for live location plus a GPS-device adapter; pickup and drop alerts; hostel rooms, beds, allocation, fees, attendance and visitors; library catalogue, issue and return, fines; inventory stock and purchases; biometric/RFID device adapter (Q5).
**Exit criteria:** bus location updates reach parents within the agreed latency; a device adapter posts attendance through the same guarded API.

**Built (2026-12-25):** `tests/integration/test/phase12.test.ts` drives a trip end to end. A driver's fixes reach a parent's open stream with a server-side p95 of about 20 ms in process (20 fixes; the test fails above 1 s). A latency target was never agreed: ADR 0014 proposes 10 s end to end (p95), with the server-side 1 s checked in CI. A GPS tracker feeds the same trip through `packages/devices` (`DeviceClient`, OsmAnd parser). An ATTLOG upload through the same client marks a student present via `AttendanceService.save` and a staff member in and out via the HR day rules. The request passes `PipelineGuard` (plan entitlement, permission, scope) and is audited with the device as the actor. Replays answer "duplicate"; a revoked or rotated key is refused; a person cannot post punches and a tracker cannot either. The test also covers boarding alerts, period billing once per rider, the transport clock, beds (one per student, one per bed), roll-call alerts sent once, the hostel visitor log, library limits and fines through fee invoices, and inventory purchases that balance in the ledger. Stock that never goes below zero holds even when two issues race. `cross-tenant.test.ts` checks that 25+ Phase 12 routes find none of another tenant's records. `e2e/phase12.spec.ts` covers the new screens on desktop and phone sizes with axe. The Tally export (Phase 8) needs no change: purchases and module invoices reach the ledger it exports. **Not yet shown:** no real terminal, tracker or phone in a moving bus was used. The Redis fan-out across API instances is built but not run in CI (the test is in process). Vendor-native push protocols (ZKTeco ADMS and others) need the bridge PC. The end-to-end latency needs a field test once the target is agreed. Details: ADR 0014.

### Phase 13: Launch hardening

**Scope:** third-party penetration test and fixes; OWASP review; load tests for the peak days (results, fee deadline, payroll); DR drill (PITR restore, per-tenant restore tooling; RPO 15 min, RTO 4 h); zero-downtime deploy verification; DPA, FERPA school-official and SOPIPA terms, privacy notices; Enterprise dedicated schema/DB placement and custom domains; Enterprise API keys; production Terraform apply in both regions; status page live; on-call rota and runbooks.
**Exit criteria:** the pen test has no open high or critical findings; the restore drill meets RPO/RTO; load tests meet the performance targets; the go-live checklist is signed off.

**Built (2026-12-25):** what the repository can deliver is in place and tested. What only people can finish is prepared and listed in `docs/operations/go-live-checklist.md`. **After the gate (2026-12-25):** every OWASP finding is fixed: a hashed script-src CSP on static exports, Dependabot, and signed releases with digest-only Terraform. The web and admin apps now build as the static exports their hosting expected. A staging load suite has been proven against a local stand-in (ADR 0015 section 13).

- **Pen test:** scope and rules are in `docs/security/pentest-scope.md`, and the external test has not run. The internal OWASP review (`docs/security/owasp-review.md`) found six issues (`docs/security/findings.md`). Three are fixed: API response headers, framing, and production containers that would not have started without `COOKIE_SECURE`. One Medium (no script-restricting CSP) and two Lows are open, with no High or Critical. `pnpm audit --prod` is clean.
- **Restore drill:** `pnpm dr:drill` passes locally with RPO 14 s and RTO 8 s against targets of 15 min and 4 h. Per-tenant restore is tested in `phase13-placement.test.ts`. The cloud drill on RDS is for operators.
- **Load tests:** `pnpm test:load` meets every target at 5,000 students and 5,000 staff on one laptop: results p95 731 ms, attendance per task p95 475 ms, fee deadline p95 1,324 ms, reads during a 5,000-person payroll p95 833 ms. A staging run is still needed (`docs/operations/load/`).
- **Zero-downtime:** migration lint in CI, readiness-based draining (tested), rolling deploys with rollback, and a migration task that runs before the services.
- **Enterprise:** dedicated databases (not dedicated schemas: ADR 0015 section 2) with move and restore tooling, custom domains with DNS verification, and API keys. Each is covered by integration tests and the cross-tenant suite.
- **Legal:** drafts of the DPA, the US student-privacy terms and both privacy notices, for counsel. Acceptance is recorded per version.
- **Infrastructure:** production Terraform for both regions and the control plane, including live classes and support inbound email. CI checks it with `terraform fmt`/`validate` and builds the container images; neither has run on this machine. **Not applied:** the apply is an operator action.
- **Operations:** the status page (static, hosted apart), runbooks for every alarm, the on-call shape (names to fill in), peak-event planning and the go-live checklist.
- **Also built:** the inbound support-email adapter that Phase 4 deferred to here.

Details: ADR 0015.

---

### Phase 14: Canteen

Added on 2027-01-02 at the owner's request; it is not in the requirements draft. **Reading used:** a canteen module for each school, college, institute, tuition academy or individual teacher that runs one. Canteen operators as a separate kind of customer (no school) is Q17, not built here.

**Scope:**

- **Menu.** Items have a price, a category, veg or non-veg, allergen tags and whether they can be sold. Items can be linked to an inventory item (Phase 12), so packaged goods reduce stock. Menus are set per day and per meal slot (break, lunch, evening), per branch, with a cut-off time for pre-orders.
- **Who can pay.** Students and staff. Each person can have a **prepaid canteen wallet**, or the organisation chooses **post-paid**, where purchases go on the monthly fee invoice the way library fines and transport fees do (Phase 12).
- **Wallet top-ups:**
  - by parents in the app, through the organisation's own gateway, in bypass mode as with fees (Phase 8)
  - at the office in cash, entered by the accountant
  - monthly meal plans billed through fee invoices

  Platform collection stays behind the Q8 flag.

- **Counter sales.** A counter screen (PWA, tablet or phone) finds the buyer by scanning the ID-card QR code (Phase 5), by an RFID card through the device adapter (Phase 12, Q5), or by name with a photo. It then rings up items and charges the wallet, the fee account or cash. Each sale has a receipt, and an idempotency key so a retry never charges twice.
- **Offline counters.** The counter keeps selling when the network drops. It queues sales on the device, like offline attendance (Phase 6), and syncs them later. See D15 for how far a wallet may go below zero offline.
- **Parents' controls.** See balance and purchases; set a daily spending limit; block categories or items (for example, no fried food); get low-balance and purchase notifications (Phase 9 channels).
- **Allergies and diet.** The student profile gets structured fields for allergies and diet (veg, vegan, Jain, halal, no beef, no pork and so on), replacing free text for this purpose. They are health data, so only roles that need them can see them. The counter warns before a sale that clashes, and refuses it unless a staff member overrides it with a reason, which is audited.
- **Pre-orders.** Students or parents order from the day's menu before the cut-off. The kitchen gets a preparation list (count per item per slot per branch), and the counter marks orders collected. Orders not collected are handled by a tenant rule: refund, or charge anyway.
- **Money and accounts.** Every wallet change is an append-only entry, and the balance is their sum. In the tenant ledger (Phase 8):
  - a top-up is a liability (money held for the student)
  - a sale moves it to canteen revenue
  - a refund when a student leaves, or on request, pays it back

  Refunds need approval, and no API key may approve one. Tax per item is configurable, defaulting to none (Q16).

- **Reports.** Daily sales by counter, item and slot; top-ups and refunds; total wallet balance, which must equal the ledger liability; stock used; pre-order uptake; and a parent's statement. All can be exported to CSV and Excel. The Tally export (Phase 8) includes canteen entries.
- **Plans and permissions:**
  - a new plan module `canteen`, in Enterprise by default like the other Stage C modules, until the Super Admin places it elsewhere
  - permissions `canteen.view` (own or own children), `canteen.sell`, `canteen.manage`, `canteen.refund` (excluded from API keys) and `canteen.reports`
  - a new role template "Canteen staff", holding `canteen.sell` at branch scope
- **Isolation.** Every new table is a tenant table with forced RLS, and the cross-tenant suite covers every new route.

**Decisions needing approval:**

| #   | Decision                           | Proposal                                                                                                                                                                                                                                                                                                   | Why                                                                                                                                                              |
| --- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D14 | Prepaid, post-paid or both         | Both, chosen per organisation. Prepaid wallet is the default.                                                                                                                                                                                                                                              | Prepaid protects the canteen's cash and gives parents control. Post-paid suits schools that already bill everything monthly and reuses fee invoices as they are. |
| D15 | Offline sales and negative balance | Online, a wallet never goes below zero (checked in the same transaction, tested under concurrency like Phase 8 payouts). Offline, a counter may sell up to an **offline allowance per student per day** (default ₹100 / $5); any shortfall becomes a debt shown to parents and taken from the next top-up. | A lunch rush cannot stop for Wi-Fi, but an unlimited offline sale would let a wallet go far negative.                                                            |
| D16 | Cooked food and stock              | Only packaged items reduce inventory stock. No recipes or ingredient costing in this phase.                                                                                                                                                                                                                | Recipe costing is a kitchen-management product of its own. It can follow if schools ask.                                                                         |

**Open questions:**

| #   | Question                                                                                                                                                                                                                                                                             | My suggested answer                                                                                                                                                                            |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Q14 | **Is a canteen wallet regulated stored value?** In India it should be a closed-system prepaid instrument (usable only at the issuer's own canteen, no cash-out except a refund), which RBI does not license. In the US, unused balances may fall under state unclaimed-property law. | Keep it closed: no transfers between people, no cash-out except a refund to the payer. Counsel to confirm for both countries before launch. Refund the balance when a student leaves.          |
| Q15 | **US free and reduced-price meals (National School Lunch Program).** Eligibility is confidential, and claiming reimbursement has its own rules.                                                                                                                                      | Out of scope for this phase. Schools record a meal plan paid by the school, with no eligibility data stored. A proper NSLP integration is a later decision.                                    |
| Q16 | **Tax on canteen sales.** In India, food an educational institution supplies to its own students is generally GST-exempt, but an outside caterer charges GST. In the US, school meals are usually exempt from sales tax.                                                             | A tax rate per item, default 0%, set by the organisation's accountant. Receipts show tax when it is set.                                                                                       |
| Q17 | **Outside canteen contractors, and canteens as customers.** Many schools let a contractor run the canteen, and the money belongs to the contractor.                                                                                                                                  | Phase 14: the school collects and pays the contractor through recorded payouts (Phase 8, bypass mode). A canteen operator signing up as its own customer is a separate, later phase if wanted. |

**Exit criteria:**

- **Concurrency:** 20 sales against one wallet at the same moment never take it below zero when online, and never below the offline allowance when synced from offline.
- **Money matches:**
  - wallet balances equal the sum of their entries and the ledger liability account, checked by a nightly job that reports any difference
  - top-ups through the organisation's gateway match its settlement report, with the Phase 8 reconciliation extended to them
- **Safety:** a sale clashing with a recorded allergy or diet is refused unless overridden with a reason, and the override is audited. Only permitted roles see allergy data.
- **No double charges:** a counter that goes offline mid-rush, sells, and comes back online syncs every sale exactly once.
- **Speed at lunch:** a load scenario of 1,000 counter sales in 20 minutes across 5 counters, with parents reading balances, keeps sales under 1 s at p95 and pages under 2 s at p95.
- **Isolation and accessibility:** the cross-tenant suite covers every canteen route, and the new screens pass axe on desktop and phone sizes.

**Built (2027-01-02), with D14–D16 and the suggested answers to Q14–Q17:**

- **Concurrency and money:** `tests/integration/test/phase14.test.ts` fires 20 sales at one wallet at once: it never goes below zero, because a database trigger refuses the debit under the row lock. Offline sales synced later stop at the allowance; past it they are recorded as unpaid, not refused. Every wallet change is an append-only entry posted to the ledger in the same transaction. The nightly check (wallets = entries = the "Canteen wallets" liability) runs in the test after every kind of movement.
- **Gateway:** online top-ups use the organisation's own gateway only. They credit the wallet once per gateway reference, and the Phase 8 reconciliation recovers a top-up whose webhook never arrived.
- **Safety:** a clash with a recorded allergy or diet is refused with the list of clashes, and selling anyway needs a reason, which is audited. Allergies and diets are structured fields on the student profile, viewed under the medical-notes rule.
- **No double charges:** a batch synced twice records each sale once.
- **Speed:** a lunch-rush scenario was added to `pnpm test:load`: 1,000 top-ups, then 1,000 sales from ten tills across five counters, mixed with wallet reads. It ran in 23.7 s with no errors, sales and reads at p95 237 ms, and the balance check agreed afterwards. This was on the development laptop, as with Phase 13.
- **Isolation and accessibility:** `cross-tenant.test.ts` covers the canteen routes, and `e2e/phase14.spec.ts` covers the counter (including offline), the family wallet, setup, office, reports and the profile's allergy fields, with axe on desktop and phone sizes.
- **Plan changes:**
  - An offline shortfall is settled by the office, not taken silently from the next top-up.
  - Monthly meal plans are covered by postpaid billing.
  - CSV and Excel export of the canteen reports, stock used and pre-order uptake are not built.
- **Open for people:** counsel must confirm the closed-wallet reading (Q14, go-live checklist L8). No real card reader or counter tablet was used.

Details: ADR 0016.

## 8. Top risks

1. **v1 scope is very large** (16 modules plus live video and payroll, in two countries). Mitigation: phase gates, feature flags, and consider a closed beta after stage B with selected tenants.
2. **The regulatory blockers** (payment aggregator rules, DPDP Rules, COPPA/FERPA) can delay the money and onboarding flows. Mitigation: bypass mode first, and legal review scheduled before Phase 3 and Phase 8.
3. **Video cost**: encoding compute can eat the storage saving. Mitigation: the Phase 10 benchmark before committing.
4. **Cross-region identity (D4)** adds complexity early. Mitigation: it is built and tested in Phase 1 before anything depends on it.
5. **Payroll statutory accuracy** depends on vendors. Mitigation: vendor sandbox tests in Phase 11 exit criteria.

---

## 9. Approval checklist

- [ ] Technical decisions D1–D13 (§2): accept, or name changes
- [ ] Product, legal and business questions Q1–Q13 (§3): answers, or accept my suggested answers
- [ ] Phase order (§6)
- [ ] **Approve Phase 0 to start**
