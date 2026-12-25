# ADR 0009: Assessment, grading templates, results, report cards and online tests

- Status: accepted (Phase 7)
- Date: 2026-12-24
- Plan reference: IMPLEMENTATION_PLAN Phase 7 and §5 (`grading_scheme_template` with versioning); requirements draft modules "Assessment" and "Results", Flow 5, data model rows `assessment`, `assessment_component`, `mark`, `result`, `report_card`; plans table ("Growth: full assessment/results … analytics")

## Context

The draft asks for:

- exam terms and schedules, subjects and maximum marks
- continuous assessment (class tests, assignments, projects)
- marks entered by the Subject Teacher up to a lock date, moderated by the HOD and approved by the Principal
- grading schemes for CBSE, ICSE, Indian state boards, US schools (A–F, 4.0 GPA, standards-based, California first) and college CGPA/credits; schemes are configurable templates, so a new board or country needs no code change
- results computed from assessment weights, with optional rank and percentile
- report cards from templates, with Class Teacher remarks and Principal sign-off
- online MCQ tests from a question bank, auto-graded (Growth plan and above)

Flow 5 adds:

- computing results and generating report cards for a whole school runs as a background job
- publishing can hold results for students with fee dues, if the tenant turns that on
- every change after lock is audit-logged with the old and new mark

Exit criteria:

- a 5,000-student school computes results and generates report cards in the background
- editing a published scheme does not change already-published results
- post-lock edits are audited with old and new values

## Decision

### 1. Assessments, components and the exam schedule

An **assessment** is one exam or piece of continuous assessment for one group (a class, a section, a programme or a semester) in one academic year, optionally inside a term.

- Its kind is one of exam, unit test, class test, assignment, project, practical or online test. The kind is a label: every kind is marked the same way.
- It has a date range and an optional **marks lock date**. Marks lock at the end of that day in the tenant's time zone.
- Its **components** are the papers. Each component is a subject plus a part name ("Theory", "Practical", or a standard's name in standards-based grading), with maximum marks, optional pass marks and optional credits (for CGPA).
- A component may carry a date, start and end time and a room. These make up the **exam schedule**, which students and parents see.
- Components keep their own maximum, so a 20-mark practical and an 80-mark theory paper combine correctly.

The **exam terms** are the academic year's terms from Phase 5. No second term list exists.

### 2. Mark sheets and Flow 5

Marks are entered on a **mark sheet**: one component for one group that holds students (usually a section). A sheet moves through these states:

| State       | Who acts (permission, scope)                      | What they can do                                                                             |
| ----------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `draft`     | Subject Teacher (`marks.enter`, subject in group) | Enter and save marks; submit once every student has a mark, `absent` or `exempt`             |
| `submitted` | HOD (`marks.moderate`, department of the subject) | Change marks (moderation), return the sheet to the teacher with a note, or mark it moderated |
| `moderated` | Principal (`marks.approve`, branch)               | Approve, or return it                                                                        |
| `approved`  | —                                                 | Locked                                                                                       |

Further rules:

- **Who moderates when there is no HOD.** A Principal also holds `marks.moderate` at branch scope, so a school without HODs still works.
- **Separate scope checks.** Each step checks scope against the sheet's own target: branch, the group chain, and the departments of the group and of the subject. The Maths teacher of 8A cannot open 8B's sheet, nor 8A's Science sheet.
- **When a sheet is locked.** A sheet locks when it is approved or when its assessment's lock date has passed, whichever comes first.
- **Changes after lock.** Only `marks.edit_after_lock` holders can change a locked sheet, and they must give a reason. Every changed mark is audited as `marks.changed_after_lock` with the student, the old and new score or status, and the reason.
- **Moderation is audited too.** Moderation changes are audited the same way, as `marks.moderated`.
- **Marks.** A mark is a score between 0 and the component's maximum (two decimals), or `absent` (counts as zero), or `exempt` (left out of the maximum: medical, transfer).
- **When results go stale.** Any mark change in an assessment that a result set uses marks that set **stale**. A stale set cannot be published until it is recomputed.

### 3. Grading schemes: versioned templates

Each tenant has its own **grading schemes**. A scheme has immutable **versions**, and each version holds its rules as JSON:

```ts
interface GradingRules {
  basis: 'percentage' | 'standards';
  bands: { min: number; grade: string; points: number | null; label?: string }[]; // highest first
  passPercent: number | null; // per subject; null = no pass/fail
  aggregate: 'percentage' | 'gpa' | 'credit_gpa' | 'none';
  decimals: number; // rounding before banding (half-up)
  gpaScale?: number; // 4, 10…
}
```

How the rules are applied:

- **Banding.** A subject's percentage is rounded to `decimals`. Its grade is then the first band whose `min` it reaches.
- **`percentage` aggregate.** Overall = the mean of subject percentages, banded with the same bands.
- **`gpa` aggregate.** Overall = the mean of grade points, weighted by credits when components carry them. This is the US 4.0 scale.
- **`credit_gpa` aggregate.** SGPA = credit-weighted points for this result. CGPA = credit-weighted points over this result plus the student's earlier published credit-GPA results.
- **`none` aggregate.** Standards-based grading. Each component (standard) gets a level, and each subject gets a level from its overall percentage. No overall grade.
- **Pass or fail.** A student passes if every subject reaches `passPercent`. If any non-exempt mark is missing, the result is `incomplete`.

**Built-in templates.** These live in code (`packages/domain/src/grading.ts`):

- CBSE (8-point, A1–E, pass 33)
- ICSE (pass 33)
- Indian state board (Distinction/First/Second/Pass, pass 35)
- US letter grades with plus/minus on the 4.0 scale
- California standards-based (4 Exceeds, 3 Meets, 2 Nearly meets, 1 Not yet)
- College CGPA (UGC 10-point O–F, pass 40, credit-weighted)

How templates are used:

- **Copying.** Creating a scheme copies a template's rules into version 1. A tenant can also write its own rules, so a new board or country needs no code change.
- **Checking.** Rules are validated: bands strictly descending, a band at 0, at most 20 bands, points present when the aggregate is GPA-based.
- **Values are starting points.** The template values are common published scales. Each school should check them against its board's current circular before publishing. That is why they are copied, not referenced.

**Editing makes a version, never a change.**

- Editing a scheme creates version n+1. Versions are append-only: the application role cannot update or delete them.
- A **result set** names the exact version it uses.
- A result row stores the grade, points and pass/fail it produced, not just the marks.
- So editing a scheme never changes a computed or published result. Moving a result set to the new version is an explicit action, followed by a recompute (§4).

### 4. Result sets, revisions and computation

A **result set** is "Term 1 result for Class 8". It holds:

- the class group
- the assessments it combines, with **weights** (for example Periodic Test 10, Notebook 5, Half-yearly 85; weights are normalised, so they need not add to 100)
- the scheme version
- the report-card template
- rank (`none`, `section` or `class`) and percentile options

For each subject, a student's percentage is the weighted mean of their percentage in each assessment that has that subject. Assessments where the student is exempt from every component of that subject are left out.

**Rank and percentile.**

- Rank uses standard competition ranking (1, 2, 2, 4) on the overall percentage, or on GPA for GPA schemes.
- Students whose result is `incomplete` are not ranked.
- Percentile is `(below + 0.5 × equal) / n × 100`, rounded to one decimal.
- Attendance for the term (or year) is summarised with the Phase 6 `summarise` rules and stored with the result.

**Computing runs as a background data job (`results_compute`).**

- **Runs on both paths.** The job runs on the same runner as exports and imports (ADR 0006 §11): in the API process without Redis, or in the worker with Redis. Both share `packages/data-jobs`.
- **Data access.** The job loads every mark of the set in a few set-based queries. It computes in memory with the pure functions in `packages/domain/src/grading.ts`, then writes result rows in batches of 500.
- **Revisions.** A compute writes **revision n+1** of the set's rows. It never overwrites earlier revisions.
- **Publishing a revision.** Publishing records `published_revision`. Students and parents see only that revision.
- **Recomputing after publish.** A recompute after publishing makes a new draft revision. The published one stays visible until the new one is signed and published.
- **One compute at a time.** A set has at most one running job. Starting another returns 409 `job_running`.

### 5. Remarks, sign-off, holds and publishing

- **Remarks.** Class Teacher remarks (`report_cards.sign_class`, group scope) are kept per student per set, so they survive recomputes.
- **Sign-off.** The Class Teacher signs off their section, and the Principal (`report_cards.sign_principal`) signs off the set. A sign-off names the revision it approved. A recompute therefore needs fresh sign-offs.
- **Publish preconditions.** Publishing (`marks.publish`) needs:
  - a computed, non-stale revision
  - every mark sheet of the included assessments approved
  - the Principal's sign-off on that revision

  Class sign-offs are shown as progress, not enforced: not every school has a Class Teacher for every group.

- **Fee-dues hold (Flow 5).** The tenant setting "hold results for fee dues" turns holds on.
  - Phase 7 has no fee ledger (that is Phase 8). So holds are placed per student by `marks.publish` or `fees.collect` holders, with reason `fee_dues` or `other`.
  - With the setting off, new `fee_dues` holds are refused (409 `fee_hold_off`). A hold that exists always withholds, whatever its reason, so turning the setting off never releases results by surprise; holds are released one by one.
  - Phase 8 adds holds automatically from the ledger at publish.
  - A held student and their guardians see "result withheld, contact the office", not the marks.
  - Releasing a hold after publishing makes the result visible at once.
- **Publishing runs as a second background job (`report_cards`).** It generates one PDF report card per student (pdf-lib, see §6), stores it under `files/{tenant}/report-cards/{set}/{revision}/{student}.pdf`, and then marks the revision published.
  - Generation is idempotent per student, so a retried job skips cards already written.
  - Withheld students get a card too, so releasing a hold needs no regeneration.
  - Their card is not served until the hold is released.

### 6. Report cards

A **report-card template** is a tenant row of display options, not free HTML:

- title
- what to show: rank, percentile, attendance, remarks, grade scale and per-assessment columns
- footer text
- signature labels

A default template exists in code. The PDF has:

- the tenant name
- the student
- the subject table: per-assessment percentages, final percentage, grade and points
- the overall result
- attendance
- remarks
- sign-offs, with name and date
- the grading scale

**Stack addition: `pdf-lib`** (MIT, pure JavaScript, no native code). The repository had no PDF writer. Certificates render as printable HTML in the browser, which cannot run 5,000 times in a background job.

**Limitation.** pdf-lib's built-in fonts cover Latin text only (WinAnsi). Characters outside that set are replaced with "?" in the PDF. The in-app report card (HTML) shows every script. Embedding a Unicode font (Noto) is noted for the localisation work in Phase 9.

### 7. Online tests (Growth and above)

These sit in the `online_tests` module, so the plan check applies. The pieces:

- **Question bank.** MCQ questions per subject and class, with one or several correct options, marks, an optional difficulty and tags.
- **Tests.** A test belongs to a group and a subject, with:
  - an open and close window
  - a duration
  - shuffling
  - optional negative marking (a fraction of the question's marks)
  - when to show the score: after submit, after close, or never
- **Publishing a test.** Publishing a test **copies** its questions into the test, so later bank edits do not change a live test.

How a student takes a test:

- **Starting.** Starting creates one attempt per student, with a server-side deadline = min(start + duration, close).
- **What the student is sent.** The student receives questions without answers, in a per-attempt order.
- **Saving.** Answers autosave. Saves after the deadline are refused (409 `test_closed`).
- **Grading.** Grading happens on submit, or when anyone reads the attempt after its deadline (lazy finalisation; no sweeper needed).
- **Scoring.** A question scores its marks if the chosen options equal the correct set exactly, scores −(negative × marks) if answered wrongly, and scores 0 if blank. The total is floored at 0.
- **Copying to marks.** A teacher can copy scores into a linked assessment component's mark sheet. The copy follows the normal mark-entry rules (§2), so a locked sheet is not written.

### 8. Analytics (Growth and above, `analytics` feature)

For a computed set, these are computed from result rows on request, with no new tables:

- per subject: average, highest, lowest, pass rate and grade distribution
- overall distribution
- section comparison

There is also a student's trend across published sets.

### 9. Permissions and plan

These come from the existing catalogue:

- `assessments.view`, `assessments.manage`
- `marks.enter`, `marks.moderate`, `marks.approve`, `marks.edit_after_lock`, `marks.publish`
- `grading.manage`
- `results.view`, `results.compute`
- `report_cards.sign_class`, `report_cards.sign_principal`
- `analytics.view`
- `online_tests.manage`, `online_tests.take`

What each plan gets:

- **Starter** (module `assessment`): assessments and marks entry.
- **Growth** (modules `results` and `online_tests`, feature `analytics`): results, report cards, online tests and analytics.

How students and parents are checked:

- Students and parents reach results through `self` and `linked_children` on the student target.
- Whole-class lists use the `NO_STUDENT` placeholder (ADR 0008), so parents cannot list classmates.

### 10. Isolation

Every new table is tenant-scoped, with forced RLS and composite foreign keys.

- `grading_scheme_version` and `result` revisions are append-only for the application role.
- Report-card files live under the tenant's `files/` prefix, so tenant deletion removes them.
- The cross-tenant suite covers every new route.

## Consequences

- **Results are snapshots.** They are reproducible and auditable. The cost is storage: one row per student per revision, about 2 KB each, so 5,000 students × a few revisions a term is small.
- **Hold behaviour will change in Phase 8.** Until then, fee-dues holds are manual, which the gate report states. Phase 8 makes them automatic without a schema change.
- **Report-card PDFs are Latin-script only** until Unicode fonts are embedded (Phase 9). The in-app card is complete.
- **New dependency:** pdf-lib, in `packages/data-jobs`.
