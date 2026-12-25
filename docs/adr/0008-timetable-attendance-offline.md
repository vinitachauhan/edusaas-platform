# ADR 0008: Timetable, substitutions and attendance (with offline marking)

- Status: accepted (Phase 6)
- Date: 2026-12-24
- Plan reference: IMPLEMENTATION_PLAN Phase 6; requirements draft modules 3 (Timetable) and 4 (Attendance), Flow 4, "Performance" (attendance save under 1 s), "Accessibility" (offline attendance in the PWA), data model rows `timetable_slot`, `attendance_session`, `attendance_record`, `recording`

## Context

The draft asks for:

- class-wise and teacher-wise timetables built from periods, subjects and rooms, with clash detection
- substitutions when a teacher is away
- daily attendance by the Class Teacher and per-period attendance by the Subject Teacher
- modes: manual and QR/ID scan now; biometric/RFID devices (Phase 12) and online-class auto-attendance (Phase 10) later
- a class recording, by link or upload, stored against the period and its attendance; "recording pending" until the upload lands; storage counts against the plan
- offline marking in the PWA that syncs when back online (Flow 4)
- lock times: an edit after lock needs Class Teacher or Principal approval and is audit-logged
- instant absence alerts to parents

Exit criteria:

- an attendance save takes under 1 s at p95
- marking offline, reconnecting and syncing works with no duplicates
- an edit after lock needs approval and is audited

## Decision

### 1. Timetable

A **slot** is group × weekday × period, with a subject, a teacher (a staff record) and an optional room, for one academic year. Periods come from the branch's bell schedules (Phase 5); a slot's weekday must be one of its bell schedule's days.

**Clashes** compare clock times, not period ids, because two bell schedules can overlap. On the same weekday and academic year, two slots clash when their times overlap and any of these holds:

- the same teacher
- the same room
- the same group, or one group is inside the other (a Class 6 assembly clashes with a Section 6A period)

Creating or changing a slot that clashes is refused with `409 clash` and the list of clashing slots. Timetable writes take a transaction-scoped advisory lock per organisation and academic year (not per branch, because a teacher can work in more than one branch), so two people cannot save clashing slots at the same moment. `GET /v1/timetable/clashes` lists clashes that already exist, for example after someone moved a bell schedule's times.

Changing a bell schedule's periods now updates periods in place by position. Removing a period that slots use is refused (`409 period_in_use`), so slots never lose their time.

Views: by group (class-wise), by teacher (teacher-wise), by room, and "mine" for a teacher (their staff record's slots, plus their substitutions).

Parallel electives (two subjects for one group at the same time) are not in Phase 6: the group rule would flag them. They arrive with subject groups in Phase 7 if needed.

### 2. Substitutions

A substitution names a slot and a date, and either a substitute teacher or "cancelled" (a free period). One per slot and date.

- The substitute must be free then: no slot of their own at an overlapping time that weekday (unless that slot is itself covered or cancelled that day), and no other substitution at that time.
- `GET /v1/substitutions/suggest` lists free teachers in the branch, those who teach the subject first.
- `GET /v1/substitutions/needs?staffId&date` lists an absent teacher's slots for the day.

Leave requests arrive in Phase 11 and will create these needs automatically.

### 3. Who may mark

Marking needs `attendance.mark`, and the plan check (Flow 3) runs first.

- **Daily** attendance for a group: `attendance.mark` whose scope covers the group (a Class Teacher's group scope, or a branch or tenant scope).
- **Period** attendance for a slot: needs the plan feature `period_attendance`. Either `attendance.mark` covers the group and subject, or the caller holds `attendance.mark` somewhere and is the slot's timetabled teacher, or that day's substitute.

Being on the timetable is an administrative assignment made by people with `timetable.manage` or `substitutions.manage`. It lets that teacher mark that period only. It does not let them read other records.

A register is a whole class, so its authorisation target carries a placeholder student id. `self` and `linked_children` grants, which match a child's own group for notices and timetables, therefore never open a class register. Parents and students see attendance through `GET /v1/attendance/mine` and the student routes, which name the child.

### 4. Sessions and records

A **session** is either:

- daily: group × date
- period: group × date × period, with the slot, subject and teacher copied onto the session so later timetable changes do not rewrite history

Each session has one **record** per student: `present`, `absent`, `late`, `half_day` or `excused`, with an optional note and a source (`manual`, `scan`, `offline`).

Unique indexes make a second daily session for the same group and date, or a second period session for the same period, impossible.

Dates in the future are refused. So are non-working days, using the branch calendar from Phase 5 (holidays, weekly offs, extra working days).

**Save is one request.** `PUT /v1/attendance/sessions` carries the whole register. The server does it in one transaction:

1. one session upsert
2. one batched `insert … on conflict do update` for the records
3. the audit row and any alert rows

A save for 60 students is a handful of statements, well inside the 1-second p95 target. The integration tests measure the p95.

### 5. Offline marking and sync (Flow 4)

The PWA's service worker keeps the app shell and the attendance screens' code available offline. API calls are never cached.

When a teacher opens a register, the roster and the current session are copied into IndexedDB on that device. A save made online goes straight to the server. A save made offline, or one whose request fails on the network, goes into an **outbox** in IndexedDB. The outbox is sent:

- on reconnect
- on opening an attendance page
- by a "Send now" button

A refusal from the server (not a network failure) removes the save from the outbox and is shown to the teacher.

Every save carries an **operation id** (a UUID made on the device) and the **base version** of the session it started from.

- **Duplicates.** The server stores each operation id with its result (`attendance_sync_op`). A retried operation returns the stored result and changes nothing, so a flaky connection cannot double-apply a save. Retries are common: the request can succeed after the phone has lost signal. The unique session keys mean two devices can never create two sessions for the same register.
- **Conflicts.** The session has a version number, and every record remembers the version that last changed it. A record from the device is applied unless the server's record changed after the device's base version and now holds a different status. In that case the server's value is kept and the response lists the conflict, which the screen shows ("Kept Diya as present, marked by Ms Rao at 9:12"). Records the device did not send are left alone. Put simply, a change made since you last saw the register is never silently overwritten.
- **Lock at sync time.** If the session is locked when the operation arrives, the changes become a change request awaiting approval (§6), not a direct edit. This includes a register first created offline. An offline save has no reason typed, so the request records "Marked offline before the lock time". The response says so. The device's clock is never trusted for this.
- **Device data.** The device keeps only the registers this teacher opened in the last 7 days. It is cleared on sign-out and when switching organisation, unsent saves included; the attendance screens say how many saves are waiting and warn about this. Rows are keyed by organisation, so two organisations on one device never mix.

### 6. Lock times and approvals

Each session gets `locks_at` when it is created, from the organisation's attendance settings:

- **daily:** a time on the same day, in the organisation's timezone (default 18:00)
- **period:** a number of minutes after the period ends (default 120)

Before the lock, people allowed to mark can change the register freely; each save is audited with counts.

After the lock:

- **Change request.** Anyone allowed to mark can ask for a change with a reason. It waits for someone holding `attendance.edit_after_lock` over the group: the Class Teacher for their group, or the Principal.
- **Direct change by an approver.** An approver's own change applies at once and is recorded the same way, as an approved request.
- **What is audited.** Applying any change after lock writes `attendance.changed_after_lock` with each student's old and new status, the requester, the approver and the reason.
- **Who can decide.** Rejection is audited too. A requester cannot approve their own request unless they hold `attendance.edit_after_lock` themselves.

### 7. QR/ID scan mode

ID cards (Phase 5 templates) now print a QR code with `EDS1.<studentId>.<mac>`. The mac is an HMAC-SHA256 over the prefix and student id, truncated to 128 bits, with a per-tenant secret kept in the region database (`tenant.scan_secret`); the secret being per tenant binds the code to the organisation. A forged or other-organisation card is refused, and rotating the secret invalidates every printed card. The secret is left out of organisation data exports. `GET /v1/certificates/:id` returns the code for ID cards that are not revoked.

The scan screen uses the browser's `BarcodeDetector` with the camera where it exists. It always offers a text box as well, which a USB or Bluetooth scanner types into; the admission number can be typed too.

Each scan calls `POST /v1/attendance/scan` with the register (kind, group or slot, date) and the code, and marks that student present; naming the register rather than a session lets the first scan create it. Scanning needs a network connection. Offline, the screen falls back to manual marking.

The QR is drawn on the page with the `qrcode` package the web app already uses for two-step setup. No new dependency is needed.

### 8. Recordings

A period session can have one recording: either a link (https only) or an uploaded audio or video file.

- **Who attaches.** `recordings.upload` over the group (a group- or subject-scoped permission), or the teacher who taught that lesson that day (timetabled or substitute).
- **Recording pending.** "Recording to follow" (`PATCH /v1/attendance/sessions/:id`) marks the session `recording_status = pending`. The upload then runs separately and may finish after the save. The upload is streamed to object storage without being held in memory, and its type is checked from its first bytes (MP4/MOV, WebM/MKV, MP3, M4A, Ogg, WAV). The size limit is `RECORDING_MAX_BYTES`, 2 GiB by default.
- **Plan checks.** Recordings need the plan feature `class_recordings`. Uploads count against the plan's `storage_gb`: documents plus recordings are summed, and an upload that would pass the limit is refused (`403 plan_limit`, limit `storage_gb`). Document uploads are now checked against the same limit.
- **Viewing.** Playback uses the same 5-minute signed links as documents, after a `recordings.view` check on the group (so parents can watch their child's class) or for staff who can open the register.

In-app recording, encoding and retention rules are Phase 10.

### 9. Absence alerts

Saving or changing a register writes notification rows in the same transaction, for each student newly marked with an alerting status. Alerting statuses are a setting: absent by default, with late optional. For period attendance, alerts are off by default.

- **Recipients:** one row per guardian and channel. In-app reaches guardians with an app account; SMS and email go to guardians with a phone or email.
- **Dispatch.** After commit, the API sends them at once (in-process). A sweep every `NOTIFY_SWEEP_SECONDS` retries failures, up to 5 attempts. "Instant" therefore means seconds after the save, not a batch.
- **Dedupe.** A dedupe key (session, student, status) means re-saving the same register never alerts twice, even if a mark is corrected and then set back.
- **Corrections.** If an absence is corrected to present after the alert went out, the parent gets one correction message.
- **Delivery.** SMS and email go through the existing message sender: logged locally, and real providers, DLT templates and credit deduction come in Phase 9.
- **Message content.** Alerts carry the student's first name, the date, the period if any, and the organisation's name. Never the note.

### 10. Settings

`attendance_setting` holds one row per tenant:

- the daily lock time
- the period lock minutes
- which statuses alert
- whether period absences alert
- the alert channels

Changing it needs `tenant.settings.manage`. Locks already set on existing sessions do not move.

### 11. Isolation

Every new table follows ADR 0002:

- `tenant_id`, composite `(tenant_id, id)` foreign keys, forced RLS
- the cross-tenant route test covers every new route

`attendance_sync_op` and notification sweeps find work through security-definer functions that return ids only, as the data-job sweep does.

## Consequences

- One save request per register keeps the server simple and fast, and makes offline sync a replay of the same request.
- Conflict handling is per student and visible to the teacher. It needs a version per record, a small cost.
- Teachers on the timetable can mark their periods without a role assignment per section. The grant stays narrow (that period, that day) and only for people whose role includes `attendance.mark`.
- Locked registers never change without a second person, unless the changer is themselves an approver. Either way the old and new values are in the audit log.
- Alerts reach parents seconds after the save, even with no Redis, and never twice for the same absence.
- New environment settings: `RECORDING_MAX_BYTES` and `NOTIFY_SWEEP_SECONDS`.
