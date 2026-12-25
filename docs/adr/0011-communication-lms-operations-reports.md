# ADR 0011: Communication, learning, operations, dashboards, reports and the PWA

- Status: accepted (Phase 9, approved 2026-12-24)
- Date: 2026-12-24

## Context

Phase 9 covers the draft's sections 9 to 12. They share a lot: an audience model (who a message, event or assignment is for), files (attachments, submissions, photos), notifications on several channels, and summaries over data from earlier phases.

- **Communication (§9):**
  - notices and circulars by audience (school, class, section, role)
  - teacher–parent chat with office hours and moderation
  - class group posts by Class Representatives, if enabled
  - push, SMS, email and WhatsApp (through approved templates), with a credit balance per tenant
  - an event calendar and PTM scheduling
- **Learning (§10):**
  - homework and assignments, with submission and grading
  - a study material and recordings library per subject
- **Operations (§10):**
  - service-team tasks: a manager raises a task (repair, cleaning) and assigns a worker; the task is tracked to done with photos
  - a visitor log at reception
- **Reports (§11):**
  - role dashboards: Director (all branches), Principal (branch), Teacher (my classes), Parent (my children)
  - standard reports in PDF and Excel
  - scheduled email reports
- **Platform (§12, §13):**
  - a PWA that installs on phones, with push notifications and offline attendance
  - WCAG 2.1 AA
  - a low-bandwidth mode

Exit criteria:

1. Messaging credits are deducted correctly and stop at zero.
2. Dashboards load in under 2 s at p95.
3. The axe audit passes.

## Decision

### 1. Audiences

Notices, posts and calendar events all use one audience model:

- **Where:**
  - the whole organisation
  - one branch
  - one group (a class, a section or a batch); a group includes the groups under it
- **Who:** any of `staff`, `students` and `parents`. An empty list means everyone at that place.

**Seeing an item.** The viewer holds the module's view permission somewhere that covers the place:

- An organisation-wide item reaches every holder of the permission.
- A branch item reaches people whose grant covers the branch, plus students and parents of children enrolled in that branch.
- A group item reaches people whose grant covers the group or any group under it. A notice to Class 6 reaches 6A's teacher, its students and their parents, but a notice to 6B does not reach 6A.

The viewer's kinds come from their membership:

- a linked student record makes them a student
- linked children make them a parent
- any other role makes them staff

A person can be several of these at once.

**Posting.** The poster needs the post permission over the place: organisation scope for organisation-wide items, the branch for branch items, and the group for group items.

### 2. Notices and class posts

- **Notices.** A notice has a title, a body (plain text with line breaks, up to 5,000 characters) and an optional attachment (PDF or image), and it may be pinned.
  - When published, every member in the audience gets an in-app notification, plus any channels the poster picks: push, email, SMS, WhatsApp.
  - Before posting, the screen shows how many people will be reached and how many credits SMS and WhatsApp would use.
  - **Paid channels.** SMS and WhatsApp can be picked only by someone who holds `notices.post` over the notice's branch or over the whole organisation. A Class Teacher posting to their section reaches families in the app, by push and by email, but cannot spend the organisation's credits.
  - Read receipts are stored. The poster and moderators see "read by N of M".
- **Class posts** are short posts (up to 1,000 characters) in a section's feed.
  - They work only when the feed is switched on for that section, by someone who manages delegations there (the Class Teacher).
  - Class Representatives post with the `notices.post` grant their role already carries at group scope.
  - Classmates, their parents and the section's teachers read the feed.
  - Posts send in-app notifications only, never paid channels.
  - The Class Teacher and moderators can hide a post. Hiding is audited.
- **Withdrawing.** A notice can be withdrawn by its poster or by anyone who could post it. It disappears for readers; the audit log keeps it.

### 3. Teacher–parent chat

- **Conversations.** A conversation links one staff member and one guardian about one student.
  - A parent can start one with their child's Class Teacher or subject teachers: the people whose `messages.send` grant covers the child's section, at group or subject scope.
  - A teacher can start one with the guardians of a student their own grant covers.
  - There is one conversation per (staff member, guardian, student).
- **Messages** are text only (up to 2,000 characters) in v1. Attachments in chat are left out so files don't spread outside moderation.
  - Each side keeps a read pointer.
  - The other side gets an in-app and push notification, at most one every 10 minutes per conversation.
- **Office hours.**
  - Each staff member sets weekly windows in the tenant's time zone. The organisation sets the default.
  - The organisation also picks the mode for parent messages outside office hours:
    - `hold` (default): the message is delivered and the parent sees the hours, but the teacher's notification waits until the next window opens.
    - `block`: the message is refused with the next opening time.
  - Teachers can send at any time.
- **Moderation** (`messages.moderate`, branch or organisation scope):
  - A participant can report a message.
  - Moderators see reported conversations, can open any conversation in their scope (each opening is audited), hide a message with a reason, and close a conversation to new messages.
  - Hidden messages show "hidden by a moderator" to both sides.
- **Delivery.** The open conversation polls every 10 s (every 30 s in low-bandwidth mode), using an `after` cursor. WebSockets or server-sent events can replace polling later without changing the data model.

### 4. Channels, providers and templates

- **Channels:** in-app, push, email, SMS and WhatsApp. Earlier phases' alerts (absence, fee reminders and receipts) gain push and WhatsApp as options in their settings.
- **Providers** are chosen by environment. `log` is refused in staging and production, as before.

  | Channel    | Providers                                                       |
  | ---------- | --------------------------------------------------------------- |
  | Email      | Amazon SES (SESv2)                                              |
  | SMS, India | MSG91, sending the DLT template id, sender header and entity id |
  | SMS, US    | Twilio                                                          |
  | WhatsApp   | Meta WhatsApp Cloud API, with pre-approved templates            |
  | Push       | Web Push with VAPID                                             |

- **Text.** Message text comes from one English template per kind and channel. SMS text is plain GSM-7 where possible, so messages stay one segment.
- **DLT (India).**
  - Every SMS must match a template registered on the DLT portal. Organisations enter their entity id, sender header and the template id for each message kind.
  - An Indian organisation's SMS for a kind without a registered template is not sent. It is marked `skipped` with the reason, and no credit is used.
  - WhatsApp works the same way, with the approved template's name and language for each kind.
- **Recipients.**
  - Guardians are reached through their guardian record's phone and email.
  - Staff and students with accounts are reached through their account's verified email and phone, falling back to the staff record.
  - Push goes to every device the member has turned on.

### 5. Credits

- **Balances.**
  - Each organisation has one balance for SMS and one for WhatsApp in its region (`message_credit`), with `check (balance >= 0)`.
  - Every change is a row in `credit_txn`: purchase, grant, send, refund or adjustment, with the balance after it.
  - Email, push and in-app are free.
- **Cost.**
  - An SMS costs one credit per segment per recipient. GSM-7 segments are 160 characters, or 153 when split; Unicode segments are 70, or 67 when split.
  - A WhatsApp template message costs one credit.
- **Deduction** happens at send time, in the transaction that claims the queued message:
  - An `update … set balance = balance - n where balance >= n` either takes the credits or matches no row.
  - With too few credits, the message gets the status `no_credit` and is not sent. Later messages in the queue keep trying, so a top-up resumes delivery for anything still queued.
  - If the provider then fails, the credits are refunded in the same transaction and the message is retried.
  - Concurrent senders cannot take the balance below zero: the conditional update and the check constraint each stop it.
- **Buying.**
  - The SMS and WhatsApp credit packs are seeded as one-time add-ons (Phase 3).
  - The billing page gains "Buy credits": a quote with purpose `addon` becomes an invoice of kind `addon`, paid like any other invoice.
  - Buying needs `tenant.billing.manage`, like any other purchase. Holders of `messaging.credits.manage` see balances and use, and are pointed to billing.
  - A pack is on sale only once the Super Admin has set its one-time price. The seeded packs have no price, so none is offered until then.
  - A pack cannot be bought while an invoice is outstanding, or while the subscription is cancelled or suspended.
  - When the invoice settles, the control plane records a `credit_grant` and pushes it to the region. The push is idempotent on the invoice, so a retry never adds credits twice. Unpushed grants are retried by the billing clock.
  - The Super Admin can also grant credits from the console, with a reason. The grant is audited.
- **Low balance.** When a send takes a balance below the organisation's warning level (default 100), holders of `messaging.credits.manage` get one in-app notification per channel per day.

### 6. Push notifications and the PWA

- **Push.**
  - The browser subscribes with the region's VAPID public key, and the subscription (endpoint and keys) is stored against the member's device.
  - Messages are encrypted per RFC 8291 (aes128gcm) and signed with a VAPID JWT (ES256) using Node's crypto, without a third-party library.
  - An endpoint that answers 404 or 410 is deleted.
  - Payloads carry a title, a short body and a link inside the app, never marks, amounts or message text. A lock screen should not show a child's details.
- **Install.** Settings → This device offers "Install" when the browser supports it, and otherwise says how to add the app to the home screen (the only way on iPhone). The home page offers once to turn on notifications; "Not now" is remembered on the device.
- **Low-bandwidth mode** is switched on per device (Settings → This device), and automatically when the browser reports Save-Data or a 2G connection. A choice made on the device wins over the automatic one. It:
  - polls conversations every 30 s instead of 10 s, and only while the tab is visible
  - asks for the dashboard's lighter version (counts only, no lists)
- Attachments and photos are always loaded only on request, through short-lived links, whatever the mode.

### 7. Calendar and PTMs

- **Events** have a title, a description, a start and end (or all-day), a place, an audience (§1) and a kind: event, exam, PTM, holiday or other.
  - The calendar view merges events with Phase 5 holidays and Phase 7 exam papers that have dates.
  - Posting needs `events.manage` over the place.
- **PTMs** are events with bookable slots.
  - The organiser picks the taking-part teachers, a slot length and the time window. Slots are generated for each teacher.
  - A parent books one slot per teacher per child, for teachers of that child's section. Booking is one conditional update, so two parents can never hold the same slot.
  - A parent may cancel up to 2 hours before the slot.
  - Teachers see their schedule. Parents get a confirmation, and a reminder the day before.

### 8. Homework, assignments and the library

- **Assignments** belong to a section and a subject. They have a title, instructions, an optional attachment, a due time, optional maximum marks, and a choice of whether late submissions are allowed.
  - Teachers with `assignments.manage` over that subject in that section create, publish and grade them.
  - Publishing sends in-app and push notifications to students and their parents.
- **Submissions.**
  - A student submits text, a file (PDF or image, up to 10 MB), or both, until the due time. After it, they can only submit if late submissions are allowed, and the submission is marked late.
  - A student can resubmit until the work is graded.
  - Teachers grade with marks and feedback, or return the work for redoing.
  - Students and parents see the grade.
- **The library** lists study material per subject:
  - files
  - links
  - the period recordings from Phase 6 for that subject in the viewer's sections, when the plan includes class recordings
  - Material can target a class (with its sections) or be branch-wide for the subject.
  - Adding material needs `materials.manage`. Viewing needs `lms.view`, and recordings also need the Phase 6 access rules.

### 9. Files

Phase 9 files go into one `stored_file` table: notice attachments, assignment attachments, submissions, material, task photos and visitor photos.

- **Upload.** A file is uploaded first and attached in the next request.
  - Each file is checked by its first bytes: PDF, PNG, JPEG or WebP; up to 10 MB, or 25 MB for material.
  - Files never attached are deleted after 24 hours.
- **Downloads** use 5-minute signed links, after the owning item's access check.
- **Storage.** Stored files count towards the plan's `storage_gb`, with documents and recordings.

### 10. Service tasks and the visitor log

- **Service tasks.**
  - Managers (`service_tasks.manage`, branch) raise a task with a title, a category, a place, a priority, an optional due date and optional photos, and assign a worker.
  - Workers (`service_tasks.work`) see their tasks, move them to in progress, and mark them done with a note and at least one photo. The photo requirement is a setting, on by default.
  - The manager can reopen or cancel a task.
  - Every change is a history row, so the task shows who did what and when.
  - Assignment notifies the worker in-app and by push.
- **The visitor log** (`visitors.manage`, branch) records name, phone, purpose, whom they came to see (a staff member, or text), an optional student (for pick-ups), the ID shown, a badge number, an optional photo, and check-in and check-out times.
  - The front desk sees who is still inside.
  - Entries older than the retention setting (default 365 days) are deleted nightly.

### 11. Dashboards

One endpoint, `GET /v1/dashboard`, returns the widgets the caller's grants allow:

- **Organisation or branch** (`reports.view` at organisation, branch-set or branch scope), per visible branch:
  - students and staff
  - today's attendance rate
  - fees collected today and this month, outstanding dues and defaulters
  - open enquiries, open service tasks and visitors inside
  - The Director sees every branch; a Principal sees theirs.
- **Teacher:**
  - today's lessons and the registers still to mark
  - submissions waiting for grading
  - unread messages
- **Parent and student**, per child:
  - today's attendance and the last 30 days' rate
  - fees due
  - homework due this week
  - the latest published result
- **Everyone:** unread notices, upcoming events and PTM bookings.

Performance:

- Each widget is one indexed aggregate.
- Results are cached in memory per member for 60 seconds, and refreshed early when the member changes something.
- The integration suite measures p95 over 50 requests against 5,000 students with 30 days of attendance and fees. The criterion is p95 under 2 s on a development laptop; it is also asserted in CI.
- `?lite=1` returns counts only.

### 12. Standard and scheduled reports

- **Catalogue.** Standard reports come from one catalogue in code. Each has a key, the permission it needs, its parameters, and a function that returns rows within the caller's visibility:
  - attendance summary
  - student strength by class
  - fee collection, dues and defaulters (Phase 8)
  - assignment completion
  - service tasks
  - visitor log
- **Formats.** Every report downloads as PDF (a table, Latin fonts as in ADR 0009), Excel or CSV.
- **Schedules.**
  - A schedule runs a report daily, weekly or monthly at an hour in the tenant's time zone, and emails the file.
  - Recipients are members of the organisation who themselves hold the report's permission. Their account email is used, so personal data never goes to an address outside the organisation.
  - The report runs with the schedule owner's grants at run time. If the owner has lost the permission, the schedule pauses and tells them.
  - Each run is recorded with its outcome.

### 13. Accessibility

- New screens follow the existing patterns:
  - labelled fields and hints
  - status and alert regions
  - tables with headers and keyboard-scrollable wrappers
  - no colour-only meaning
  - visible focus
  - 44 px touch targets
- The Playwright suite runs axe (WCAG 2.1 AA rules) on every screen it opens, on desktop and phone sizes, and Phase 9 adds every new screen to it.
- The Phase 9 suite also checks reflow (WCAG 1.4.10): no screen may be wider than a 412 px phone. This found a select whose long option text widened the page; select fields are now capped at their container's width.

### 14. Permissions and plans

- **Permissions.** The Phase 1 catalogue is used unchanged:
  - `notices.view`, `notices.post`, `messages.send`, `messages.moderate`, `messaging.credits.manage`, `events.manage` (communication)
  - `lms.view`, `assignments.manage`, `assignments.submit`, `materials.manage` (lms)
  - `service_tasks.*`, `visitors.manage` (operations)
  - `reports.view`, `reports.schedule` (reports)
- **Plans.**
  - Communication and reports are in Starter and above.
  - LMS and operations are in Enterprise, as seeded in Phase 3, until the Super Admin moves them.
  - Notifications for alerts from earlier phases are sent whatever the plan.

### 15. Isolation

- Every new table is tenant-scoped, with forced RLS and composite `(tenant_id, id)` foreign keys.
- The cross-tenant suite enumerates the new routes.
- Internal routes (credit grants) use the service token, like the entitlements push.

## Consequences

- One audience model and one file store serve every Phase 9 module, so new modules (transport alerts, hostel notices) reuse them.
- Messaging can be paid for, cannot overspend, and keeps delivering what is still queued once credits are topped up.
- Chat is near-real-time by polling, which is simple to run but costs a request every 10 s per open conversation.
- The real providers (SES, MSG91, Twilio, WhatsApp Cloud) follow their documentation but are untested against live accounts until keys exist. DLT and WhatsApp template approval are the organisation's own registrations.
- Per-branch allocation of credits is not built: credits are organisation-wide.
- The dashboard is cached for 60 s per member. "Refresh" bypasses the cache; nothing else clears it early.
- Server-rendered notification text (for the Phase 9 kinds) is English until the templates are translated.
