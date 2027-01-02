# EduSaaS Platform

Multi-tenant education management SaaS for schools, colleges, institutes, tuition academies and individual teachers, in India and the US, with a canteen module for organisations that run one.

- Plan and phases: [docs/architecture/IMPLEMENTATION_PLAN.md](docs/architecture/IMPLEMENTATION_PLAN.md)
- Architecture decisions: [docs/adr/](docs/adr/)

## Layout

| Path                    | What                                                                 |
| ----------------------- | -------------------------------------------------------------------- |
| `apps/api`              | Regional API (NestJS modular monolith): India on 4000, US on 4010    |
| `apps/worker`           | Background jobs (BullMQ), health on 4200                             |
| `apps/auth-edge`        | Global sign-in, identifier directory, tenant switcher, port 4100     |
| `apps/control-plane`    | Admin console API: staff, roles, tenants, flags, impersonation, 4400 |
| `apps/media-worker`     | Recording encode/QC (built in Phase 10), health on 4300              |
| `apps/web`              | Tenant web app + PWA (Next.js), port 3000                            |
| `apps/admin`            | Admin console (Next.js), port 3001                                   |
| `packages/db`           | Kysely, migrations, RLS helpers, `check-rls`                         |
| `packages/config`       | Validated environment loading                                        |
| `packages/domain`       | Money (minor units), time zones                                      |
| `packages/permissions`  | Permission catalogue, role templates, scope rules                    |
| `packages/identity`     | Identifier normalisation/HMAC, tokens, edge assertions               |
| `packages/directory`    | Control-plane directory (persons, tenants, edge sessions)            |
| `packages/http`         | Shared HTTP errors, validation, rate limiting                        |
| `packages/testing`      | Throwaway PostgreSQL for tests                                       |
| `tests/integration`     | Multi-region end-to-end and cross-tenant suites                      |
| `packages/entitlements` | Subscription state → allowed actions                                 |
| `packages/i18n`         | Translation files (ICU messages)                                     |
| `packages/ui`           | Shared React components and design tokens                            |
| `packages/web-client`   | Browser API calls, passkey ceremonies, URL fragment helpers          |
| `infra/terraform`       | Global, India and US stacks (skeleton)                               |

## Getting started

Requirements: Node 24 (22.13+ works), pnpm 12 (`npm i -g pnpm`), and ideally Docker.

```bash
pnpm install
pnpm dev:keys                        # creates .env and .env.us, fills local-only keys and secrets

# Local services, with Docker:
docker compose up -d                 # Postgres 18 (3 databases), Redis, MinIO, Mailpit, LiveKit
# ...or without Docker (PostgreSQL only; worker queues stay disabled):
pnpm db:local                        # keep this terminal open

pnpm db:migrate all latest           # control plane + India + US databases (owner role)
pnpm db:check-rls all                # every tenant and identity table must be protected
pnpm db:seed                         # demo tenants: Greenfield School (India), Apex Coaching (US)
pnpm db:seed-billing                 # EXAMPLE USD prices, today's FX rate, 21-day trials for the demo tenants
pnpm admin:bootstrap --email you@company.test --name "Your Name"   # first Super Admin: prints an invite link
pnpm dev                             # all apps, India API on 4000
pnpm dev:us                          # second terminal: US API on 4010 (reads .env.us, then .env)
```

Locally there are three databases, matching production's layout (IMPLEMENTATION_PLAN §1, [ADR 0003](docs/adr/0003-identity-federation-and-authorization.md)): `edusaas_global` (control plane, used by the auth edge), `edusaas_in` and `edusaas_us`.

### Signing in

Tenant users sign in at http://localhost:3000/sign-in with a password, a one-time code, or Google/Microsoft when the `SSO_*` values are set. Accounts with two-step verification then use a passkey, an authenticator code or a recovery code. After that they choose an organisation, and can manage passkeys, recovery codes and sessions at `/security`.

Platform staff use the Admin console at http://localhost:3001. Open the invite link that `pnpm admin:bootstrap` printed, set a password or choose Google/Microsoft, then set up a passkey or authenticator app. Two-step verification is required before anything else opens. More staff are invited from the Staff page. Impersonation needs a ticket, a reason and a Support Lead's approval. Break-glass needs approval from a Super Admin or SRE. Both expire on their own ([ADR 0004](docs/adr/0004-admin-console-and-platform-access.md)).

The same flows over HTTP: one-time codes are printed in the console of the API that sends them (`MESSAGE_SENDER=log`). For example, the parent who has a child in each region:

```bash
curl -s localhost:4100/v1/login/otp/start -H 'content-type: application/json' -d '{"identifier":"parent@example.test"}'
# → {"challengeId":"in.…"}; the India API console shows: login_otp → parent@example.test {"code":"123456"}
curl -s localhost:4100/v1/login/otp/verify -H 'content-type: application/json' -d '{"challengeId":"in.…","code":"123456"}'
# → {"status":"signed_in","token":"EDGE",…}
curl -s localhost:4100/v1/tenants -H 'authorization: Bearer EDGE'                  # switcher: both organisations
curl -s localhost:4100/v1/assertions -H 'authorization: Bearer EDGE' -H 'content-type: application/json' -d '{"region":"us"}'
curl -s localhost:4010/v1/auth/session -H 'content-type: application/json' -d '{"assertion":"…"}'   # → regional token
curl -s localhost:4010/v1/tenant -H 'authorization: Bearer REGIONAL' -H 'x-tenant-id: <tenantId>'
```

`pnpm db:seed` prints the other demo accounts (owners, a VP who also teaches Maths, a Class Teacher and a Class Representative). Org Owners must set up two-step verification (`POST /v1/me/mfa/totp/setup`, then `/confirm`) before they can use tenant data.

### Billing and signup (Phase 3)

New organisations sign up at http://localhost:3000/signup (India or the United States) and start a 21-day trial. Owners manage the plan, billing details, payment and invoices at `/billing`. Staff manage plans, slabs, add-ons, country prices, FX rates, coupons, invoices, credit notes, the GST report and revenue analytics in the Admin console. Rules: [ADR 0005](docs/adr/0005-billing-entitlements-and-signup.md).

The draft leaves prices "TBD", so a fresh database has none: set them under Plans, or run `pnpm db:seed-billing` for example prices. Without Razorpay or Stripe keys (outside staging and production), checkout goes to a simulated gateway page on the control plane where you choose to pay or fail. Billing jobs (renewals, retries, reminders, FX import, metering) run every `BILLING_TICK_SECONDS`; the Billing page's "Run billing jobs now" runs them at once.

### Support, help, data requests and the status page (Phase 4)

- **People in an organisation** search help articles and ask EduSaaS support at `/help` (with attachments), follow replies there and by email, and rate the answer. `/status` is the public status page.
- **Owners** export everything or close the organisation at `/organisation/data`.
- **Anyone signed in** can ask the organisation about their own personal data at `/my-data`; those who answer use `/privacy-requests`.
- **Staff** work the support queue, SLA settings and report, help articles, announcements, the status page and data requests in the Admin console.

Rules: [ADR 0006](docs/adr/0006-support-desk-data-requests-announcements-status.md).

Locally nothing external is needed:

- Without Linear or Jira keys, escalations create a simulated issue whose status you can move from the ticket page.
- Without `SENTRY_*`, the context panel says error tracking is not connected.
- Files and exports go to a local folder served by the regional API with signed links. Without `REDIS_URL`, export and deletion jobs run inside the API.
- SLA breaches, auto-close and due deletions run every `SUPPORT_TICK_SECONDS`; "Run now" under Support settings runs them at once.
- Inbound email: locally, post to `/v1/support-hooks/email` (signed with `SUPPORT_INBOUND_SECRET`). In production, SES and a Lambda do it (`packages/inbound-email`, [runbook](docs/runbooks/inbound-email.md)).

### Organisation setup, people and admissions (Phase 5)

- **Administrators** set up branches and working days, the group tree (classes and sections, courses and batches…), academic years, terms, holidays, rooms and bell schedules at `/organisation/setup`, and choose what levels and people are called. Every screen then reads in those words: "Class 6 Section A" for a school, "JEE 2027 Morning Batch" for an institute.
- **Staff** keep student, parent and staff records at `/students`, `/staff` and `/guardians/view`, with siblings, documents (opened through 5-minute signed links), year-end promotion at `/students/promote`, and app invitations.
- **Bulk import** at `/imports`: download a template in the organisation's words, check a CSV or Excel file, then import. It runs in the background and gives a downloadable error report for rejected rows.
- **Admissions** at `/admissions`: enquiry, visit, test, offer, admitted. Admitting creates the student, parent and enrolment.
- **Certificates and ID cards** from templates at `/certificates`; print view in A4 or CR80 card size. A transfer certificate marks the student as transferred.
- **Consent** (Q10): purposes at `/consent`; parents and students answer at `/consent/mine`; staff record paper answers on the student record. Answers are append-only.
- Individual teachers (lite mode) see only batches: branches, rooms, admissions and certificates are hidden.

Rules: [ADR 0007](docs/adr/0007-organisation-setup-people-admissions.md). Nothing external is needed locally: uploads and error reports use the same local file store as exports, and imports run inside the API when `REDIS_URL` is not set.

### Timetable and attendance (Phase 6)

- **Timetable** at `/timetable`: by class, teacher, room, or "my timetable". People who build it add lessons into bell-schedule periods; a lesson that would double-book a teacher, a room or a class is refused, and the screen names the clashing lesson. Cover for an absent teacher, or a cancelled lesson, is arranged at `/timetable/substitutions`, with free teachers suggested (subject teachers first).
- **Attendance** at `/attendance`: today's daily registers (Class Teacher) and lessons (Subject Teacher, or the day's substitute). Each register takes present, absent, late, half day or excused, with notes, "mark everyone else present", and ID-card scanning (camera where the browser supports it, or a USB scanner or typed admission number). ID cards now carry a QR code.
- **Offline**: a register opened once on a device can be marked with no connection. Saves wait on the device and are sent once when it is back online. Marks someone else changed in the meantime are kept and shown. Unsent saves are removed on sign-out or switching organisation, and the screen says so.
- **Locks**: daily registers lock at a set time (default 18:00), lessons some minutes after they end (default 120). After that, changes go to `/attendance/changes` for approval; an approver's own change applies at once. Either way the old and new marks are in the audit log.
- **Parents** get an alert seconds after their child is marked absent (in the app, by SMS and by email, as set at `/attendance/settings`), and one correction if the mark changes. They see attendance at `/attendance/mine`, and messages at `/notifications`.
- **Recordings**: a lesson can carry a recording, by link or upload, or be marked "recording to follow". Needs the Growth plan's class recordings; uploads count towards the plan's storage.
- Monthly registers at `/attendance/register`; each student's last 90 days on their record.

Rules: [ADR 0008](docs/adr/0008-timetable-attendance-offline.md). Locally, alerts are written to the API log (set `MESSAGE_SENDER=providers` to send through the real providers, ADR 0011), and recordings use the local file store. The service worker is registered by production builds (`pnpm build && pnpm start`), not by `pnpm dev`.

### Assessments, grading and results (Phase 7)

- **Assessments** at `/assessments`: each term's exams, tests and assignments with their papers (subject, maximum marks, date and time), and an optional lock date.
- **Marks** at `/marks`: Subject Teachers enter marks (or absent / exempt) and submit; the HOD moderates; the Principal approves or sends a sheet back with a note (Flow 5). After the lock date, only people allowed to edit locked marks can change them; each change needs a reason, and the audit log keeps the old and new values.
- **Grading schemes** at `/grading`: start from CBSE, ICSE, a state board, US letter grades / 4.0 GPA, California standards-based, or college CGPA with credits, then adjust the bands. Every change is a new version: published results keep the version they were computed with. Report-card layouts and the fee-dues hold setting are on the same page.
- **Results** at `/results`: a result set weights a class's assessments. Computing and making report cards run in the background; the page updates itself. Before publishing, it lists what is still missing: unapproved sheets, class-teacher and principal sign-off, or marks changed since the last compute. Optional rank (by section or class) and percentile; remarks; withholding individual results. Analytics for the set are at `/results/analytics` (Growth plan).
- **Students and parents** see published results and download report cards at `/results/mine`; withheld results show a notice instead. Staff see results on each student's record.
- **Online tests** (Growth plan): a multiple-choice question bank at `/online-tests/questions`; tests at `/online-tests` with a time window and duration, optional shuffle and negative marking, and a choice of when students see their score. Students take them at `/online-tests/mine`: answers save as they go and the test submits itself when time is up. Scores are marked automatically and can be copied into a linked paper's mark sheet.

Rules: [ADR 0009](docs/adr/0009-assessment-grading-results.md). Locally, results and report cards are computed inside the API when `REDIS_URL` is not set, and report cards use the local file store.

### Fees, ledger and payouts (Phase 8)

- **Fee setup** at `/fees/settings` and `/fees/structure`: fee heads, structures with instalments and late fines per class or group, applied to every active student in it. Amounts lock once a structure has invoiced. Receipt prefix, financial-year start, reminder days and channels, and the organisation's own gateway accounts (Razorpay or Stripe keys are stored encrypted and never shown again; the screen gives the webhook URL).
- **Concessions and scholarships** at `/fees/concessions`: one person proposes, another approves. Approving or revoking recomputes the student's open invoices.
- **The fee counter** at `/fees` and each student's fees page: dues, fines, payments and refunds. The Accountant records cash, cheque or bank transfer (a reference is needed for cheques and transfers), refunds, bounced cheques, waived fines, ad-hoc charges and advances. Every payment gets a gapless receipt number and a PDF receipt.
- **Parents** pay online at `/fees/mine` through the organisation's gateway (bypass mode). The gateway's webhook records the payment, so a closed tab still counts.
- **Reports** at `/fees/reports`: daily collection, dues, defaulters (with "send reminders now") and concessions, on screen or as CSV or Excel. Reminders go out automatically before and after due dates.
- **Finance** (Enterprise plan) at `/finance`: trial balance and account statements from the double-entry ledger; expenses at `/finance/expenses`; payouts at `/finance/payouts`, which need a second person to approve; reconciliation runs at `/finance/reconciliation`; exports as CSV, Excel or Tally XML.
- **Platform mode** (collection through the platform, platform payouts and deposits) is built behind a per-organisation flag that stays off until legal clears Q8. A platform payout can never take the organisation's balance below zero.

Rules: [ADR 0010](docs/adr/0010-fees-ledger-payouts.md). Locally, a simulated gateway stands in for Razorpay and Stripe (checkout page, webhooks, settlement reports, payout results), and the fees clock (fines, reminders, nightly reconciliation) runs every `FEES_TICK_SECONDS`.

### Communication, learning, operations and reports (Phase 9)

- **Notices** at `/notices`: for the organisation, a branch or a class, to staff, students and/or parents. Before sending, a preview shows how many people it reaches and how many SMS and WhatsApp credits it uses. SMS and WhatsApp are allowed only for people who post to a whole branch or the organisation. Read receipts ("read by N of M"), pinning, attachments and withdrawing.
- **Class feeds** at `/notices/feed`: the Class Teacher turns a section's feed on. Class Representatives and teachers then post short updates, and teachers can hide posts. In-app only.
- **Messages** at `/messages`: parents and their child's teachers. Teachers set their own office hours (or use the organisation's). Outside them, messages are either held until hours begin or refused, depending on the setting. Anyone can report a message; moderators hide messages and close conversations at `/messages/moderation`. Conversations refresh every 10 s.
- **SMS, WhatsApp and credits** at `/messaging`: balances, use, messages stopped for lack of credits, office-hour defaults, the SMS sender ID and (in India) DLT entity and template IDs, and WhatsApp template names. Credit packs are bought at `/billing#credits` by whoever manages billing. A pack is on sale only once the Super Admin has priced it. The Super Admin can also grant credits from the console.
- **Calendar** at `/calendar`: events, holidays and exam papers by month. A PTM gets slots per teacher; parents book at `/calendar/ptm` and get a reminder the day before.
- **Homework** at `/homework` (Enterprise plan): teachers set work (with an optional file, maximum marks and whether late work is accepted), publish it, then grade or return it. Students submit until it is graded. **Study material** and class recordings at `/library`.
- **Facility tasks** at `/operations` (Enterprise plan): raise, assign, start and finish tasks, with photos. A photo can be required before a task is marked done. **Visitor log** at `/operations/visitors`: check in (with an optional photo) and check out, with CSV and Excel export. Old records are deleted after the retention period.
- **Reports** at `/reports`: attendance, strength, fee collection, dues, defaulters, homework completion, tasks and visitors, viewed on screen or downloaded as PDF, Excel or CSV. **Scheduled reports** email the file daily, weekly or monthly. Each recipient gets only the rows their role can see, and a schedule pauses itself if its owner loses access.
- **Home** shows a dashboard for each role: branch figures for leaders, today's lessons and registers for teachers, each child's attendance, fees and homework for parents, and unread notices and upcoming events for everyone.
- **This device** at `/settings/device`: turn push notifications on or off, send a test, install the app, and low-bandwidth mode (also switched on automatically by Save-Data or a 2G connection).

Rules: [ADR 0011](docs/adr/0011-communication-lms-operations-reports.md). Locally, `MESSAGE_SENDER=log` prints every message to the console, push uses a key pair generated at start-up, and the communication clock runs every `COMMS_TICK_SECONDS`. Push needs the service worker, so it works in production builds (`pnpm build && pnpm start`) only.

### Live classes and recordings (Phase 10)

- **Today's lessons** at `/live`: a teacher starts the class for a timetable lesson (choosing whether to record it), and students and co-hosts join it. Recorded classes are listed with their state and the days left before deletion.
- **The live room** at `/live/room?id=`: audio, the teacher's camera and screen share through LiveKit, a whiteboard the host draws on (pen, highlighter, eraser, undo, clear, pages), and chat. The board and chat keep working without a media connection. Students publish only their microphone. When the host ends the class, attendance is marked from time in the room.
- **Playback** at `/live/watch?id=`: the board is redrawn from its strokes, synchronised with the encoded camera, screen and audio, with zoom up to 4× and the chat as it was at each moment. Managers see each track's quality checks, retry a failed encode, and download the tracks or the board and chat before deletion.
- **For managers** on `/live`: storage used against the plan, measured storage per lecture hour against the 300 MB target, join time and network quality over 30 days, and the settings (recording by default, auto-attendance thresholds, audio bitrate).
- **The media worker** (`apps/media-worker`) encodes each recorded track (AV1 and Opus), checks it (VMAF, text sharpness, duration), packages HLS and DASH, and only then deletes the raw file. The database refuses to record a raw deletion before QC passes. `pnpm --filter @edusaas/media-worker benchmark -- --input <file> --kind <board|camera>` compares encoders (Q11).
- **Retention:** recordings move to infrequent-access storage after 14 days and are deleted 90 days after the class (180 with the retention add-on), with a warning 10 days before.

Rules: [ADR 0012](docs/adr/0012-live-classes-video-pipeline.md). Locally, `LIVE_PROVIDER=local` runs classes without a media server (board and chat only), and `MEDIA_TRANSCODER=simulated` stands in for ffmpeg; its outputs are not playable video. With Docker, `docker compose --profile live up` starts LiveKit, and `--profile media` adds egress and the media worker, which needs ffmpeg (in its image).

### HR, staff attendance and payroll (Phase 11)

- **My HR** at `/hr`: staff check in and out with the device's location (the server's clock decides the time and whether they were late for their shift), see their month, ask for leave against their balances, read and download their payslips, and acknowledge appraisals shared with them.
- **Staff register** at `/hr/attendance`: one day for the staff in your scope, with manual marks by someone other than the person (audited). Approved leave cannot be overwritten by hand.
- **Leave approvals** at `/hr/leave`: approval by someone other than the requester locks the balance, writes the leave days into staff attendance, and tells whoever arranges cover when the person teaches on those days. `/v1/substitutions/away` lists them, and cover suggestions skip staff on leave.
- **HR settings** at `/hr/settings`: the leave year, late marks that cost half a day, shifts, the check-in location per branch (off, flag, or require), leave types, and contracts ending within 60 days.
- **Staff record** at `/hr/staff?id=`: shift, balance adjustments, appraisals (draft, shared, acknowledged), the pay profile (the account is encrypted; only its last four characters are shown) and salary structure versions.
- **Payroll** at `/payroll` and `/payroll/run?id=`: a monthly run for one branch or the whole organisation is computed as a background job, approved by a second person (which makes payslips final and posts the accrual), and paid as one salary payout per payslip through the ledger.

Rules: [ADR 0013](docs/adr/0013-hr-staff-attendance-payroll.md). `PAYROLL_PROVIDER=simulated` uses reference rules for India (PF, ESI, PT, TDS) and the US (federal, FICA, a flat illustrative state rate). It is for development only and refused in staging and production. The vendors (Q6) are still to be chosen.

### Transport, hostel, library, inventory and devices (Phase 12)

- **Transport** at `/transport` and `/transport/route?id=`: vehicles, routes with ordered stops (coordinates, arrival radius, pickup and drop times, a stop fee), riders, and per-period billing through fee invoices. Families see each child's route and a "watch live" link while the bus runs.
- **Live bus** at `/transport/live?trip=`: a schematic of the stops with the bus between them, fed by a server-sent event stream; it falls back to polling every 10 seconds. No map tiles are loaded. Families see a position only while the trip runs.
- **Driver app** at `/transport/drive`: start and end the day's trip, share the phone's location (fixes taken without a signal wait in the browser and go up in order), and mark riders on, off or not there. Families get "bus approaching" and boarding alerts.
- **Hostel** at `/hostel` and `/hostel/house?id=`: rooms and beds, one bed per student, morning and night roll calls (a student newly marked absent is reported to the family once), the visitor log and room billing.
- **Book library** at `/books`: issue by accession number, return, overdue fines (a student's fine becomes a fee invoice; a staff member's stays pending to collect), lost copies at replacement cost, the catalogue and the loan rules. Students and parents see their own loans.
- **Inventory** at `/inventory`: items, issues, returns, adjustments and disposals (stock never goes below zero), and purchases that add stock and post a balanced ledger entry. Purchases therefore appear in the Tally journal export with no extra step.
- **Devices** at `/devices`: register attendance terminals and GPS trackers (the key is shown once), rotate or revoke keys, enrol card and fingerprint numbers, and see punches that matched no one.
- **Device bridge** `packages/devices` (`edusaas-device`): reads ZKTeco-style ATTLOG files or CSV exports and posts them to `POST /v1/devices/punches`; it relays OsmAnd-protocol trackers to `POST /v1/transport/positions`. Set `EDUSAAS_API_URL`, `EDUSAAS_TENANT_ID` and `EDUSAAS_DEVICE_KEY`.

Rules: [ADR 0014](docs/adr/0014-transport-hostel-library-inventory-devices.md). `TRANSPORT_TICK_SECONDS` sets how often trips left running are closed and old positions pruned.

### Launch hardening (Phase 13)

- **Enterprise API keys** at `/settings/api-keys`: a key holds one role at one scope, minus permissions a key may never hold. It is shown once, and can be rotated or revoked. Send `Authorization: Bearer eak_…` with `X-Tenant-Id`.
- **Custom domains** at `/settings/domain`: add the domain, create the TXT and CNAME records shown, then verify. Serving the domain also needs a certificate and CDN alias at deploy time ([ADR 0015](docs/adr/0015-launch-hardening.md) section 3).
- **Legal terms** at `/settings/legal`: the org owner accepts the DPA (and, in the US, the student-privacy terms). The texts in `apps/web/public/legal/` are drafts for counsel ([docs/legal](docs/legal/README.md)).
- **Dedicated databases** for Enterprise tenants: set `DEDICATED_DATABASES` (API) and `DEDICATED_DATABASE_OWNER_URLS` (tools), migrate with `pnpm db:migrate dedicated`, then `pnpm tenant:move <tenant-id> <key>` ([runbook](docs/runbooks/tenant-move.md)).
- **Restore one tenant** from a point-in-time copy: `pnpm tenant:restore <tenant-id> <copy owner url> --dry-run` ([runbook](docs/runbooks/restore-one-tenant.md)).
- **Drills and load:** `pnpm dr:drill` (PITR on a throwaway cluster) and `pnpm test:load` (peak days at 5,000 students and staff); `pnpm test:load:staging` runs the same scenarios against a deployed region ([how](docs/operations/load/README.md#against-staging)). Results are in `docs/operations/`.
- **Zero-downtime:** `pnpm migrations:lint` refuses migrations that would break the running release. The API drains for `SHUTDOWN_DRAIN_SECONDS` on SIGTERM.
- **Status page:** edit `status/status.json`, then `pnpm status:build` ([runbook](docs/runbooks/status-page.md)).
- **Static sites:** the web app and admin console build as static exports (`out/`), each page carrying a hashed script policy (`eds-site-csp`). `pnpm --filter @edusaas/web start` serves the export the way CloudFront does (`@edusaas/static-site`).
- **Releases:** `.github/workflows/release.yml` builds, signs (Sigstore) and pushes the images and uploads the sites; Terraform takes images by digest only. Dependabot proposes updates weekly.
- **Production:** Terraform in `infra/terraform` (applied only by an operator, [runbook](docs/runbooks/production-apply.md)), images from `infra/docker/node-service.Dockerfile`, on-call and the go-live checklist in `docs/operations/`, security review in `docs/security/`.

### Canteen (Phase 14)

- **Setup** at `/canteen` (manager): items with price, food type, what they contain and tax; menus per day and meal with a pre-order cut-off; the kitchen list; settings (prepaid or postpaid, offline allowance, low-balance alert, uncollected pre-orders).
- **Counter** at `/canteen/counter` (Canteen staff role): find a person by card, number or name; the counter refuses food that clashes with a recorded allergy or diet unless staff give a reason, which is audited. When the network drops it keeps selling from a roster kept on the device, and sends the queue once when it is back.
- **Family wallet** at `/canteen/mine`: balance, purchases, online top-up through the organisation's own gateway, pre-orders, and limits (a daily cap, blocked categories).
- **Office** at `/canteen/office` (accountant): top-ups at the desk, refunds, unpaid offline sales, voids and postpaid billing onto fee invoices.
- **Reports** at `/canteen/reports`: sales, best sellers, top-ups, wallet totals and the nightly check that wallets, their entries and the ledger agree.
- Allergies and diets are recorded on the student profile.

Rules: [ADR 0016](docs/adr/0016-canteen.md). The canteen clock (closing past menus, the balance check) runs every `CANTEEN_TICK_SECONDS`. The module is in the Enterprise plan by default.

## Everyday commands

| Command                                                                      | What it does                                                    |
| ---------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `pnpm dev`                                                                   | All apps and package watchers                                   |
| `pnpm lint` / `pnpm typecheck` / `pnpm test` / `pnpm build`                  | Turborepo across all workspaces                                 |
| `pnpm test:e2e`                                                              | Playwright + axe smoke tests (desktop and mobile)               |
| `pnpm db:migrate [all\|global\|in\|us\|dedicated] <latest\|up\|down\|reset>` | Migrations, reversible                                          |
| `pnpm db:check-rls [all\|global\|in\|us]`                                    | Fails if a tenant table lacks tenant_id, forced RLS or a policy |
| `pnpm db:seed`                                                               | Demo tenants in both regions                                    |
| `pnpm db:seed-billing`                                                       | Example prices, FX rate and trials for the demo tenants         |
| `pnpm dev:us`                                                                | Second regional API (US) next to `pnpm dev`                     |
| `pnpm format`                                                                | Prettier                                                        |
| `pnpm migrations:lint`                                                       | Refuses migrations that are not safe for zero-downtime deploys  |
| `pnpm tenant:move` / `pnpm tenant:restore`                                   | Move a tenant between databases; restore one tenant             |
| `pnpm dr:drill` / `pnpm test:load`                                           | Restore drill; peak-day load tests                              |
| `pnpm test:load:staging`                                                     | Peak-day scenarios against a deployed region (staging only)     |
| `pnpm status:build`                                                          | Render the status page from `status/status.json`                |

Database tests need no setup: without `TEST_DATABASE_URL` they start a throwaway PostgreSQL 18 automatically. `tests/integration` starts the auth edge, the control plane and both regional APIs in-process against three fresh databases. The Playwright suite (`e2e/`) stands in for the APIs with route handlers, so it needs only the built web apps.

## Rules

- Tenant tables go in schema `app`, have `tenant_id uuid not null`, and call `app.enable_tenant_rls()` ([ADR 0002](docs/adr/0002-tenant-isolation-rls.md)).
- All interface text goes through `packages/i18n`. Store times in UTC. Store money as integer minor units.
- Apps never import from other apps; shared code lives in `packages/`.
- Every tenant route that reads or changes records declares `@RequirePermission` and checks scope on the loaded record; another tenant's records answer 404, never 403 ([ADR 0003](docs/adr/0003-identity-federation-and-authorization.md)). The cross-tenant suite fails until a new route has a fixture.
- New dependencies with install scripts must be reviewed and added to `allowBuilds`.
