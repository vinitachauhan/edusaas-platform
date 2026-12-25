# ADR 0006: Support desk, data requests, announcements and status page

- Status: accepted (Phase 4)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN D5, D12, D13, Q9, Q10, Q13, Phase 4; requirements draft "Super Admin console and platform operations", "Support team setup", "Support SLAs and hours by plan", Flow 6, "Data retention", "Privacy law, India"

## Context

The draft asks for our own ticketing system inside the Admin console:

- tickets from in-app help, email and WhatsApp (and phone for Enterprise)
- queues, assignment, SLA timers, canned replies, internal notes, CSAT
- every ticket linked to the tenant, user, plan and recent errors
- escalation to L3 as a linked issue in Jira or Linear, with its status shown on the ticket

It also asks for:

- a knowledge base inside the in-app help widget
- announcements as in-app banners and emails, to all tenants or a segment
- a public status page for incidents and planned maintenance
- data requests: tenant data export, deletion and DPDP requests, with tracking

SLA rules from the draft:

- Targets and support hours are set per plan, per country or per tenant.
- Hours are in the tenant's own timezone.
- Timers run from "ticket raised" and pause only while waiting on the tenant.

Phase 4's exit criteria:

- An SLA breach is detected correctly across timezones and holidays.
- An escalated ticket shows the linked issue's status.
- A full tenant export completes as a background job.

## Decision

### 1. Where the data lives

D5 puts tickets in the control plane, in India. These control-plane tables are new:

- `ticket`, `ticket_message`, `ticket_event`
- `support_queue`, `sla_policy`, `support_calendar`, `support_holiday`, `canned_reply`
- `kb_article`
- `announcement`, `announcement_delivery`
- `status_component`, `status_incident`, `status_incident_update`
- `issue_link`, `data_request`

A ticket keeps a snapshot of the requester's name and contact, because replies must reach them. This is personal data in India for US requesters too. It is already listed under Q9 (legal to confirm).

Anything a requester uploads stays in the tenant's region (D5). The ticket stores only the region and object key; the regional API streams the file to staff after checking their permission. Tenant data used to build an export or answer a DPDP request never leaves the region.

### 2. Channels

| Channel            | How a ticket arrives                                                                                                                                                                                                                                                                             | How replies go out                                 |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| In-app             | Web app → regional API `/v1/support/*` → control plane `internal/v1/support/*`. The region adds the tenant, the user, their roles and the tenant's timezone, so the requester cannot forge them.                                                                                                 | In the widget, plus email if the requester has one |
| Email              | `POST /v1/support/inbound/email` with a provider-neutral JSON body (from, to, subject, text, message id, in-reply-to), signed with HMAC-SHA256 under `SUPPORT_INBOUND_SECRET`. The adapter from our mail provider (SES receiving → Lambda) is infrastructure, built with the Phase 13 Terraform. | Email sender (SES in production, log locally)      |
| WhatsApp           | WhatsApp Business Cloud API webhook: verify-token handshake on GET; on POST, `X-Hub-Signature-256` checked against `WHATSAPP_APP_SECRET`.                                                                                                                                                        | WhatsApp sender                                    |
| Phone (Enterprise) | An agent logs the call as a ticket with channel `phone`.                                                                                                                                                                                                                                         | Agent's choice                                     |

Matching senders and threading replies:

- An email or WhatsApp sender is matched to a person by the identifier HMAC (D4), which the control plane can already compute. If the person belongs to exactly one tenant, the ticket links to it. Otherwise the ticket stays unlinked until an agent links it.
- Replies thread on a per-ticket token in the reply address (`support+<token>@`) or on `[T-000123]` in the subject. WhatsApp threads on the sender's most recent open ticket.

Who can contact support from the app: holders of a new tenant permission, `support.contact`. By default these are the owner, director, manager, principal, vice principal, HOD and accountant templates. Parents and students contact their school, not us.

Contacting support and exercising data rights must keep working while a tenant is read-only or suspended. So these permissions belong to a new entitlement action class, `account`, allowed in every state except `deleted`.

### 3. Tickets, queues and assignment

**Statuses and what moves a ticket between them:**

| Status           | Meaning                                                          | SLA clock  |
| ---------------- | ---------------------------------------------------------------- | ---------- |
| `new`            | Raised, nobody has replied                                       | running    |
| `open`           | Being worked                                                     | running    |
| `pending_tenant` | Waiting on the requester                                         | **paused** |
| `escalated`      | Linked issue open with L3                                        | running    |
| `resolved`       | Answer given; the requester can reopen by replying within 7 days | stopped    |
| `closed`         | Final; a later reply opens a new ticket linked to this one       | stopped    |

- **Priorities:** `P1` (critical outage), `P2`, `P3` (default), `P4`.
- **Categories:** `how_to`, `account`, `billing`, `configuration`, `data_fix`, `bug`, `other`.
- **Default queues and routing** (tiers from the draft):
  - `general` (L1): how-to, account, other
  - `billing` (L1): billing
  - `technical` (L2): configuration, data fixes, bugs
  - `engineering` (L3): tickets move here when escalated
- **Assignment:**
  - Agents (`platform.tickets.work`) take unassigned tickets from a queue, or are assigned.
  - Support Leads (`platform.tickets.assign`) assign anyone, move tickets between queues and manage queues.
  - Round-robin is not in the draft, so it is not built.
- **Replies and notes:** a reply is public. A note is internal. The API filters notes out on the server for every tenant-facing call, so the browser never receives them.
- **Canned replies:** text with placeholders `{{requester.name}}`, `{{tenant.name}}`, `{{agent.name}}` and `{{ticket.number}}`. They are filled in on the server, so an unknown placeholder is refused, never sent raw.
- **CSAT:** when a ticket is resolved, the requester gets a 1–5 rating prompt in the widget, and a signed one-time link by email. One rating per resolution; reopening clears it.
- **Auto-close:** resolved tickets close after 7 days (a setting).
- **Impersonation link:** an impersonation request's ticket reference that matches a ticket number is linked to it and shown in the ticket's timeline.

### 4. SLA policies, business time and breach detection

**Policy resolution:** the most specific match wins.

1. tenant
2. plan and country
3. plan
4. the platform default

**What a policy holds:**

- channels
- a support calendar: weekly hours and a holiday list
- whether P1 runs 24x7
- `first_response_minutes` for P1 and for other priorities
- an optional `resolution_minutes`

**Defaults from the draft's table.** Hours are Mon–Sat 10:00–18:00 in the tenant's timezone. Holidays come from the country's calendar (IN and US are seeded with their national holidays; staff edit them).

| Plan       | First response                                             | P1 response                  |
| ---------- | ---------------------------------------------------------- | ---------------------------- |
| Solo       | 8 business hours ("1 business day" is one 10:00–18:00 day) | 8 business hours             |
| Starter    | 8 business hours                                           | 4 hours within support hours |
| Growth     | 4 business hours                                           | 1 hour within support hours  |
| Enterprise | 1 business hour                                            | 30 minutes, 24x7             |

**Interpretation, to confirm.** The draft writes "4 hours" and "1 hour" for Starter and Growth P1, without "business". It says "plus 24x7 for P1" only for Enterprise. So those two P1 targets are counted inside support hours. Both are editable.

**Business time.** `@edusaas/sla` is a pure package:

- `addBusinessMinutes(start, minutes, calendar, tz)` and `businessMinutesBetween(a, b, calendar, tz)`
- It uses IANA timezones through Luxon, so daylight-saving changes (US tenants) and holidays are handled.

**The clock.** Each ticket stores:

- `sla_started_at`
- `sla_paused_minutes`: business minutes elapsed before the current pause
- the computed `first_response_due_at` and `resolution_due_at`

Every status change recomputes the due times. Entering `pending_tenant` pauses. Leaving it resumes with the remaining business minutes from the moment of resumption. The first public reply by staff stops the first-response timer.

**Breach detection** is a job in the control plane, under an advisory lock, like the billing clock:

- It marks `first_response_breached_at` / `resolution_breached_at` when a due time passes.
- It records a `ticket_event` and notifies the queue's Support Leads.
- It takes `now` as a parameter so tests move time forward.

**SLA report** (`platform.sla.view`), over a period, by plan, priority and queue:

- tickets
- median and 90th-percentile first response (business time)
- breach rate
- CSAT

Who edits SLA policies, calendars and holidays: a new permission, `platform.sla.manage`, held by the Super Admin and the Support Lead. The draft says "the Super Admin and support managers set response targets and support hours".

### 5. Tenant context panel

Every ticket shows the tenant's context, so agents do not ask for basics. It uses only data that agents may already see under Phase 2's rules: metadata, not tenant records.

- **Directory:** org type, region, status.
- **Subscription:** plan, state, trial or renewal date, open invoice.
- **From the region:** member and staff counts, the owner's name, and the requester's roles in that tenant.
- **Recent errors:** the tenant's recent errors from Sentry.
  - The regional APIs now report unexpected errors (bugs and 5xx, not validation or permission answers) to Sentry when `SENTRY_DSN` is set. Tags are `tenant_id`, `region` and the route pattern. The SDK's data collection is switched off (users, cookies, headers, bodies, query strings, server name), and a `beforeSend` hook strips them again.
  - The panel reads the tenant's issues through Sentry's issues API with `SENTRY_API_TOKEN`.
  - Without the token, the panel says error lookup is not configured.

### 6. Escalation to L3 (Jira or Linear)

The `IssueTracker` interface has three adapters: `linear` (GraphQL API), `jira` (REST v3) and `simulated`. The simulated adapter is used when no keys are set outside staging and production, like the simulated payment gateway.

**Escalating:**

- The agent writes the issue's title and summary.
- Ticket messages are **not** copied automatically, so tenant personal data reaches the tracker only if the agent chooses to write it.
- The issue gets a link back to the ticket. The ticket moves to `escalated` and the `engineering` queue, and stores an `issue_link` (tracker, key, URL, status, last synced).

**Status sync:**

- Linear's signed webhook (`Linear-Signature`, HMAC-SHA256) and Jira's (`X-Hub-Signature`) update the link at once.
- A job refreshes open links every 10 minutes in case a webhook is missed.
- When the issue is done or cancelled, the ticket returns to `open` in its previous queue, with an event, so the agent tells the requester. It is never resolved automatically.

### 7. Knowledge base

- **Articles:** written in Markdown, with a category, an audience and a status (draft or published).
  - Audiences: `public` (anyone, including the help pages), `tenant` (signed-in tenant users) and `internal` (agents only).
- **Rendering:** with markdown-it, raw HTML turned off and only http(s)/mailto links allowed.
- **Search:** PostgreSQL full-text search (D13) over a generated `tsvector`, weighted title > summary > body.
- **Deflection:** the widget suggests articles as the requester types a subject.
- **Feedback:** "Was this helpful?" counts per article.
- **Editing:** a new permission, `platform.kb.manage`, for Support Leads and the Super Admin.

### 8. Announcements

An announcement has:

- title, body (Markdown)
- kind: `info`, `maintenance`, `feature`
- a start and optional end
- channels: banner and/or email
- a segment: regions, countries, plans, org types, subscription states, or a list of tenants; empty means everyone

Before sending, the console shows how many tenants the segment reaches.

**Banner:**

- The regional API serves the tenant's live announcements (cached for 60 s) from the control plane.
- The web app shows them on every page. Users can dismiss `info` and `feature` banners; `maintenance` stays until it ends.

**Email:**

- The control plane resolves the tenants in the segment.
- It asks each region to send to the members holding the `org_owner` template there. The region holds their addresses (D5).
- Each send is one `announcement_delivery` row per tenant, with status and recipient count. The send can be retried and is idempotent per tenant.

### 9. Status page

- **Components** are per service and region, for example "Web app", "API (India)", "API (US)", "Payments", "Live classes".
- **Incidents and planned maintenance** have:
  - status: `investigating` → `identified` → `monitoring` → `resolved`, or `scheduled` → `in_progress` → `completed` for maintenance
  - impact: `none`, `minor`, `major`, `critical`
  - the affected components
  - timestamped public updates
- A component's current status is the worst impact of its open incidents.
- **Public data:** the control plane serves `GET /v1/public/status` (CORS `*`, no credentials, cached for 30 s).
- **Page:** the web app's `/status` page shows the components, open incidents, scheduled maintenance and the last 30 days of history.
- **Editing:** a new permission, `platform.status.manage`, for SRE, Support Leads and the Super Admin.
- **Hosting limit:** the page must stay up when the platform is down. In production it is exported as static files to a separate host on its own domain, rebuilt on every change (Phase 13 infrastructure). Phase 4 builds the data, the API and the page.

### 10. Data requests

**One tracking list** in the console is `platform.data_request`. It holds kind, tenant, requester, status, due date, an event timeline and the resulting file. Kinds:

- `tenant_export`
- `tenant_deletion`
- `dpdp_forward`: a DPDP request that reached us directly and is forwarded to the tenant

Statuses: `received` → `in_progress` → `completed`, or `rejected` / `cancelled` / `failed`. Deletions also pass through `awaiting_confirmation` (the owner types the subdomain), `awaiting_approval` (a second staff member) and `scheduled`. Overdue requests are flagged.

**Full tenant export:**

- **Who asks:** the owner in the app (`data.export`), or staff with `platform.data_requests.manage` on the tenant's behalf.
- **Flow:**
  1. The control plane records the request and asks the region to start it.
  2. The region writes an `app.data_job` row and queues it.
  3. A worker builds the file.
  4. The region reports the result back. The control plane also reconciles, in case that report is lost.
- **Contents:** a ZIP with every tenant table:
  - `json/<table>.jsonl` (exact values)
  - `csv/<table>.csv` (for spreadsheets; cells that start with `= + - @` are prefixed with `'`)
  - `manifest.json`: tables, row counts, SHA-256 of each file, schema version, generation time
  - a `README.txt`
- **What is left out:** members' sign-in secrets: password hashes, TOTP secrets, passkey keys, recovery codes, sessions.
- **Isolation:** the export reads through the tenant's RLS context (`app.tenant_id`), so it cannot contain another tenant's rows.
- **Storage and download:**
  - The file is written to the region's object storage.
  - It is downloaded through a signed URL valid for 15 minutes, by holders of `data.export` (in the app) or `platform.data_requests.manage` (console).
  - Every download is audit-logged, in the tenant's log and, for staff, the platform log.
  - Files are deleted after 7 days.

**Tenant deletion ("delete with export"):**

1. The owner, or staff on their behalf, asks. A fresh full export is made first.
2. The owner confirms by typing the subdomain.
3. A staff member with `platform.tenants.delete`, other than the one who recorded the request, approves it.
4. Deletion is scheduled 14 days later. It can be cancelled until then.
5. On the day, a job deletes every tenant row in the region in one transaction, under the tenant's RLS context, and removes the tenant's files. The directory entry becomes `deleted` and the subscription `deleted`, so billing stops.
6. What is kept:
   - invoices, credit notes and payments (tax law: 8 years in India)
   - the platform audit log
   - the final export, for 30 days, then it is deleted

**DPDP requests (Q10: the tenant is the data fiduciary, we are the processor):**

- Requests about a person's data in a tenant are the tenant's to answer. They live in the region as `app.privacy_request`.
- **Kinds:** access, correction, erasure, grievance, nomination.
- **Submitting:** any signed-in user can make one about themselves from a "Your data" page. Tenant staff with a new permission, `privacy.requests.manage` (owner by default), can record one received another way.
- **Due date:** 30 days by default, as a tenant setting, until the DPDP Rules' final timelines are confirmed by legal.
- **Access:** builds a person-scoped export: their account (without secrets), memberships, roles, and their student and guardian records. Same job machinery and download rules.
- **Erasure:** the tenant decides what the law lets it erase. The tool removes the person's membership, role assignments and guardian links, and records what was kept and why.
- **Correction, grievance, nomination:** tracked with notes and a response to the requester.
- **What the console sees:** each tenant's open and overdue counts, with no personal data. A DPDP request that reaches us directly is recorded by staff as `dpdp_forward`, which creates the request in the tenant's region.

### 11. Background jobs and object storage

**Jobs (D12):** BullMQ on Redis, with the database row as the source of truth.

- The region writes `app.data_job` and, after commit, adds a BullMQ job to the `data-jobs` queue.
- The worker claims the row with `FOR UPDATE SKIP LOCKED`, so a job runs once even if it was queued twice.
- A sweeper re-queues rows still `queued` after 5 minutes, which gives outbox semantics without a separate table.
- The worker now connects to its region's database with the application role, so RLS still applies.
- Without `REDIS_URL` (local machines and the integration tests), the region runs the same job runner in-process after commit and logs that it did. Staging and production already require Redis.

**Object storage:** `@edusaas/storage` provides `put` (streaming), `get`, `delete` and `signedUrl`.

- `s3`: one bucket per region, server-side encryption.
- `local`: a folder. Signed URLs are HMAC tokens served by the regional API.
- Local storage is refused in staging and production.

### 12. Dependencies added (no stack change)

| Package                                               | Why                                                                                                                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `luxon`                                               | IANA timezone and daylight-saving arithmetic for business hours. Hand-written offsets get DST and holidays wrong. Already in the lockfile as a transitive dependency. |
| `fflate`                                              | Streaming ZIP with deflate for exports, without holding the file in memory.                                                                                           |
| `markdown-it`                                         | Knowledge base and announcement Markdown, with raw HTML off.                                                                                                          |
| `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner` | S3 storage and signed download URLs on AWS (D7).                                                                                                                      |
| `@sentry/node`                                        | Error reporting with tenant tags. Sentry was already in the draft's stack.                                                                                            |

### 13. Permissions

**Platform permissions:**

- New: `platform.sla.manage`, `platform.kb.manage`, `platform.status.manage`.
- Existing: `platform.tickets.work`, `platform.tickets.assign`, `platform.sla.view`, `platform.announcements.manage`, `platform.data_requests.manage`, `platform.tenants.delete`.
- Templates follow the draft:
  - Support Agent: work tickets.
  - Support Lead: assign, SLA reports and policies, knowledge base, announcements, status.
  - Platform Admin: data requests.
  - SRE: status.
  - Super Admin: everything.

**Tenant permissions:**

- New: `support.contact` and `privacy.requests.manage`, both in the `account` action class.
- `data.export` stays in `export`.

## Consequences

**Easier:**

- Agents see tenant context, SLA state and the L3 status in one place.
- Tenants can export everything and leave cleanly.
- Requests under the data-protection laws have an owner, a due date and a trail.

**Harder or to watch:**

- **Tickets hold requester contacts and free text in India.** Agents are trained not to paste tenant records into tickets or tracker issues. Legal confirms Q9.
- **Inbound email needs the provider adapter** before launch (Phase 13). Until then only in-app and WhatsApp arrive automatically.
- **The SLA interpretation in §4** needs confirming.
- **The DPDP timelines** follow the Rules once legal confirms them.
- **Deletion is irreversible.** Hence the export first, two people, the 14-day delay and the job's single transaction. Restoring a deleted tenant from backups is the per-tenant restore tooling of Phase 13.
- **The status page is only as reliable as its hosting.** Until it is hosted separately (Phase 13), an outage of the web app takes it down too.
- **Exports are limited to 4 GB per file.** ZIP64 is not written; tenants near that size need a split export, which is not yet built.

## Implementation notes (Phase 4 build)

- **Region to control plane callbacks.** When a data job finishes, the region reports to `POST internal/v1/support/tenants/:tenantId/data-requests/:id/job`; answered DPDP forwards report to `.../data-requests/:id/privacy`. The support clock reconciles requests still `in_progress` in case a report is lost.
- **Deletion in passes.** `app.purge_tenant(tenant_id)` (security definer, one transaction) deletes from every `app.*` table with a `tenant_id`, repeating up to 20 passes and skipping rows that a foreign key still holds, then deletes the tenant row. A fixed table order would break whenever a later phase adds a table.
- **User accounts survive tenant deletion.** `identity.user_account` is the person's federated account (ADR 0003) and may belong to other tenants, so deletion removes the memberships, not the account. An account left with no memberships is not deleted yet; that sweep belongs with the identity retention rules in Phase 13.
- **Grant.** `edusaas_app` gained `select (person_id)` on `identity.user_account`, which the region needs to put the requester's platform person on a ticket. Exports list member accounts with an explicit column list (`id, person_id, display_name, email, phone, status, created_at`), never secrets.
- **Expired files.** `app.expired_data_files()` (security definer) lists export files past their expiry across tenants for the sweeper, which runs in the worker (or in-process without Redis).
- **Attachments** are uploaded to the region first (`POST /v1/support/attachments`, raw body, at most 10 MB, an allowlist of image, PDF, text, CSV, Word and Excel types). Keys must start with `support/<tenantId>/`, so one tenant cannot attach another's file. Staff open them through a 15-minute link signed by the region; the bytes never pass through the control plane.
- **Empty environment values** (`KEY=` in `.env`) now count as unset, so optional settings with formats (URLs, enums, minimum lengths) can be left blank in `.env.example`.
