# ADR 0007: Organisation setup, people, admissions, certificates and consent

- Status: accepted (Phase 5)
- Date: 2026-12-24
- Plan reference: IMPLEMENTATION_PLAN D2, D7, Q10, Phase 5; requirements draft "Organisation types", modules 1 (Organisation setup) and 2 (People), "Privacy law, India", "Scale"

## Context

Phase 5 builds the shape of each organisation and the people in it. The draft names five org types, each with its own hierarchy:

| Org type           | Draft hierarchy                                           |
| ------------------ | --------------------------------------------------------- |
| School             | Academic year > Class/Grade > Section > Subject > Period  |
| College            | Year > Department > Programme > Semester > Course > Batch |
| Coaching institute | Course > Batch > Subject > Session                        |
| Tuition academy    | Course > Batch > Session                                  |
| Individual teacher | Batch > Session (lite mode)                               |

"Terminology adapts by type. A school says 'Class 6 Section A'. An institute says 'JEE 2027 Morning Batch'. Internally both are the same group entity."

Modules 1 and 2 ask for:

- branches, academic years and terms, holidays, working days
- rooms with capacity, periods with configurable durations, bell schedules and breaks
- bulk import of students, staff and parents from Excel/CSV, with validation and an error report
- student profiles (admission number, roll number, documents, medical notes, guardians, sibling links, promotion history)
- staff profiles (qualifications, subjects, assigned sections, documents)
- an admissions pipeline: enquiry > visit > test > offer > admitted
- ID cards, transfer certificates and bonafide certificates from templates

Q10 says the tenant is the data fiduciary and collects consent; we provide the capture flow and keep the records.

Phase 5 exit criteria:

- A 5,000-student import completes with an error report.
- The same screens read "Class 6 Section A" for a school and "JEE 2027 Morning Batch" for an institute.

## Decision

### 1. One group hierarchy, many vocabularies

`app.academic_group` (Phase 1) stays the single entity for classes, sections, programmes, semesters, courses and batches, so scopes, permissions and later modules (timetable, attendance, fees) work the same for every org type.

`@edusaas/domain` gains `terminology.ts`. It is shared by the API and the web app and holds, per org type:

- `hierarchy`: the group kinds in order (school: class > section; college: programme > semester > batch; coaching and tuition: course > batch; individual: batch)
- for each kind: singular and plural labels and a display style
  - `prefix`: "Class" + "6" gives "Class 6"
  - `suffix`: "Morning" + "Batch" gives "Morning Batch"
  - `none`: the name alone, e.g. a course called "JEE 2027"
- the words for student, guardian, staff, academic year and term (a coaching centre may call a year a "Session")

A group's display name is its chain from the top, each level labelled: "Class 6 Section A", "JEE 2027 Morning Batch". A name that already starts with its label ("Class 8") is not labelled twice.

Tenants can override labels in `tenant.terminology` (jsonb, validated against the same schema). The API returns the merged terminology in `GET /v1/tenant`. Every screen formats group names through `groupDisplayName()` and never hard-codes "Class" or "Batch".

A group's kind must belong to its org type's hierarchy. A child's kind must come after its parent's kind. Levels can be skipped: a coaching batch may have no course.

College departments stay in `app.department`, and a college "course" (CS101) is an `app.subject`, as in Phase 1.

**Lite mode.** Lite mode is `orgType = individual`:

- one branch, which is never shown
- batches only
- no rooms, bell schedules, admissions pipeline or certificates in the navigation (the APIs still work, because plans decide entitlement)

### 2. Calendar

All calendar tables are tenant-scoped with RLS.

- `academic_year`: name, start and end dates, `is_current` (at most one per tenant, enforced by a partial unique index). Groups may belong to a year (`academic_group.academic_year_id`, nullable), for example batches and sections. Classes and courses usually persist across years.
- `term`: inside a year. The API checks that a term's dates fall within its year and that terms do not overlap.
- `holiday`: per branch, or tenant-wide when `branch_id` is null. Kinds are `holiday`, `vacation` and `extra_working_day` (for example a Saturday made a working day).
- `branch.working_days`: ISO weekdays (1 = Monday). New branches default to Monday–Saturday in India and Monday–Friday elsewhere.
- `GET /v1/calendar/days?branchId&from&to` returns working or non-working status per day, with the reason. Attendance (Phase 7) will use it.

### 3. Rooms, bell schedules and periods

- `room`: per branch, with capacity and kind (classroom, lab, hall, other). A group may have a home room.
- `bell_schedule`: per branch, with the weekdays it applies to (for example a shorter Saturday schedule).
- `period`: within a schedule. Each has a position, name, start and end time, and kind (`period`, `break`, `assembly`). Duration is end minus start ("Period 1 = 45 minutes"). The API refuses overlapping periods in one schedule.

Timetables (Phase 6) will reference periods and rooms.

### 4. People records are separate from accounts

A student, guardian or staff record does not need an app account. Schools import thousands of records before anyone signs in. Creating an account calls the global directory for each person (ADR 0003) and sends an invitation. Doing that 5,000 times inside an import is slow, and the school did not ask for it.

| Table                | Holds                                                                                                                                     |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `student` (extended) | date of birth, gender, status, admitted date, roll number, contact, address, blood group, medical notes, leaving details                  |
| `student_enrolment`  | one row per student per academic year: group, roll number, outcome (`active`, `promoted`, `repeated`, `left`, `graduated`, `transferred`) |
| `guardian`           | a parent or guardian as a contact; `membership_id` is set once they are invited                                                           |
| `student_guardian`   | student ↔ guardian, with relationship, primary contact and emergency contact flags                                                        |
| `sibling_link`       | explicit sibling pairs; siblings who share a guardian are also found automatically                                                        |
| `staff`              | employee number, designation, department, qualifications, joining and leaving dates; `membership_id` once invited                         |
| `staff_subject`      | subjects a staff member teaches                                                                                                           |

"Assigned sections" come from the staff member's role assignments at group scope (class teacher, subject teacher), so there is one source of truth.

**Invite to the app.** The action is available for a student, guardian or staff member. It reuses the members invite flow, which is now in `MembersService`. It creates or finds the account, adds the membership and assigns a role:

- students get the `student` template at self scope
- guardians get `parent` at linked_children scope
- staff get the role and scope the inviter chooses

When a guardian is linked, `guardian_link` rows (Phase 1, used by the linked_children scope) are written for each of their students. Linking or unlinking a student keeps `guardian_link` in step.

**Promotion.** Promotion is a bulk action from one group in year A to one group in year B, with a per-student outcome:

- `promoted` or `repeated`: the old enrolment closes and a new one opens; `student.group_id` moves
- `left` or `graduated`: the student's status changes

`student_enrolment` is the promotion history. Each promotion run is audited.

**Medical notes** are shown to anyone with `students.view` on that student, because class teachers need allergies. They are excluded from list endpoints and imports' error reports, and every read of a profile that includes them is audited.

### 5. Documents

`document` rows belong to a student or a staff member. Each has a category (birth certificate, photo, ID proof, previous marksheet, medical, qualification, other).

- Files are stored at `files/<tenant>/documents/<id>`, under the tenant prefix that deletion already removes (ADR 0006 §10).
- Uploads are raw request bodies of at most 10 MB. The content type is checked against an allowlist and against the file's magic bytes (PDF, PNG, JPEG, WebP).
- Downloads are signed URLs that last 5 minutes and are issued only after a scope check on the owning student or staff member.
- Deleting a document soft-deletes the row and removes the file.

### 6. Bulk import

An import is a `data_job` with kind `import` (ADR 0006 §11), so it runs in the worker when Redis is configured and in-process otherwise. It gets the same retry, heartbeat and stale-job recovery.

1. `POST /v1/imports?entity=students|staff&mode=validate|import&branchId=…` takes the raw file. CSV (UTF-8, with or without BOM) and XLSX are accepted, up to 10 MB and 20,000 rows. The file is stored at `files/<tenant>/imports/<job>.<ext>` and the job is queued.
2. The runner parses the file:
   - CSV uses our RFC 4180 parser.
   - XLSX is read with `fflate` (already a dependency) and a small reader for the first sheet's cells and shared strings.
   - It then validates every row against preloaded maps: groups by display path, existing admission and employee numbers, and duplicates within the file.
3. With `mode=validate`, nothing is written. With `mode=import`, valid rows are inserted in batches of 500, each batch in its own transaction, and invalid rows are skipped. A re-run is safe: rows whose admission or employee number now exists are reported as duplicates.
4. Every rejected row goes into an error report CSV: row number, column, value, message, with the formula-injection guard from Phase 4. The report is stored next to the upload and offered as a 15-minute signed link.
5. The job's `result` holds counts (total, valid, imported, failed) and the first 50 errors, so the screen can show them without a download.

Student rows can carry up to two guardians: name, phone, email and relationship each. Guardians are matched by phone or email within the tenant, so siblings share one guardian record. Groups are named by their path ("6 / A", "JEE 2027 / Morning") or by display name ("Class 6 Section A"). A template CSV with the tenant's own terminology in the header notes is downloadable.

**No new dependency.** We decided not to add an Excel library:

- SheetJS's npm release is outdated and has advisories.
- exceljs is large and pulls in many transitive packages.
- We only need to read cell values from the first sheet.

The reader handles shared strings, inline strings, numbers, booleans and date serials. It rejects encrypted or macro workbooks (`.xlsm` is refused by name and by content). It caps the uncompressed size at 50 MB to stop zip bombs.

### 7. Admissions pipeline

`admission_enquiry` holds:

- the child's and guardian's details
- the branch, the year and the group applied for
- source, an assignee, visit and test times, test score, and offer expiry
- the stage

Allowed stage moves are:

```
enquiry → visit | test | offer | rejected | withdrawn
visit   → test | offer | rejected | withdrawn
test    → offer | rejected | withdrawn
offer   → admitted | rejected | withdrawn
```

Rejected and withdrawn enquiries can be reopened to `enquiry`. `admitted` is final and creates the student (with enrolment and guardian) in the same transaction. Every move writes an `admission_event`. Enquiry numbers come from a per-tenant counter (`app.counter`), as do admission numbers when the school does not type its own.

### 8. Certificates from templates

`certificate_template` has a kind (`id_card`, `transfer_certificate`, `bonafide`, `custom`) and a body. The body is restricted Markdown-like text with `{{placeholders}}`, such as `{{student.name}}`, `{{student.admissionNo}}`, `{{group}}`, `{{guardian.name}}`, `{{dateOfBirth}}`, `{{organisation.name}}`, `{{serial}}`, `{{issuedOn}}` and `{{reason}}`.

- Rendering escapes every value. Templates cannot contain HTML, so a template cannot inject script into the printable page.
- Each tenant starts with a default template for each kind.
- `issued_certificate` keeps a snapshot of the values and the rendered text, a serial per kind from `app.counter`, and the issuer.
- A transfer certificate can be issued once per student unless revoked (partial unique index). Issuing one also marks the student `transferred`.
- The web app shows a print view (A4 for certificates, CR80 card size for ID cards). PDF generation is not needed; browsers print to PDF.

### 9. Consent records (Q10)

- `consent_purpose` holds the tenant's purposes: key, title, description, version and whether it is required. Each tenant starts with three defaults: photos in school publications, sharing data with the transport vendor, and app account for the child.
- `consent_record` is append-only (the application role has no UPDATE or DELETE). Each row holds:
  - student, purpose and purpose version
  - status: `given`, `refused` or `withdrawn`
  - who gave it: name, relationship, and membership if signed in
  - method: online, paper or verbal
  - an optional evidence document
- The current state is the latest record per student and purpose. Changing a purpose's text bumps its version, so earlier consents show as "older version".

New permissions:

| Permission       | Module | Scopes                | Given to                                     |
| ---------------- | ------ | --------------------- | -------------------------------------------- |
| `consent.manage` | people | tenant, branch        | Org Owner, Director, Principal, Receptionist |
| `consent.give`   | people | self, linked_children | Parent, Student                              |

Guardians see pending consents for their children on the home page and give or withdraw them. Staff record paper consents with an optional scanned form.

### 10. Isolation

Every new table has `tenant_id`, `enable_tenant_rls`, composite `(tenant_id, id)` foreign keys, and appears in the cross-tenant RLS test. Tenant export and deletion pick new tables up automatically (they enumerate `app` tables with `tenant_id`).

The person export (DPDP access) adds the person's guardian, staff and consent rows.

## Consequences

- One group entity keeps later modules org-type-agnostic. The cost is that every screen must format names through the terminology helper.
- Records without accounts make imports fast and keep invitations deliberate. The cost is that guardians and staff have two states (record only, or invited), which the UI shows.
- Our own XLSX reader avoids a dependency we would have to watch. The cost is that it reads values only (no formulas evaluated, no formatting), which is all an import needs.
- Printable HTML instead of server PDFs avoids a headless browser in the region. If tenants need emailed PDFs later, a renderer can be added in the worker.
