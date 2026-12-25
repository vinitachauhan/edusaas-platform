# ADR 0013: HR, staff attendance and payroll

- Status: accepted (2026-12-24, at the Phase 12 go-ahead)
- Date: 2026-12-24
- Plan reference: IMPLEMENTATION_PLAN Phase 11, Q6, risk 5

## Context

The draft (§13) asks for:

- staff attendance by app check-in with an optional geofence, by manual entry, and (Phase 12) by biometric or RFID devices; shifts and late marks
- leave types, balances, requests and approvals, with substitution hooks into the timetable
- salary structures with allowances and deductions
- statutory figures through an integrated provider in each country: PF, ESI, professional tax and TDS in India; federal and state withholding in the US
- a monthly payroll run fed by attendance and leave, payslips, and payouts through the platform or marked paid outside it
- staff documents, contracts and basic appraisals

Exit criteria: a payroll run for 500 staff completes in the background; statutory figures match the provider; payouts land in the ledger.

What earlier phases already give us:

- **Permissions** (Phase 1): `hr.staff_attendance.view|mark`, `hr.leave.request|approve`, `hr.manage`, `payroll.view|manage|run`. The `staff_self_service` role gives every staff member their own check-in, leave and payslips.
- **Staff records and documents** (Phase 5), **timetable and substitutions** (Phase 6).
- **The ledger, payouts and the platform balance** (Phase 8).
- **Data jobs in the worker** (Phases 5 and 7).
- HR and payroll are Enterprise modules.

**Q6 is still open.** The accepted answer was to pick the Indian and US providers before Phase 11; none has been named. This phase therefore builds the provider boundary and a simulated provider for each country. The choice of vendors is an open point (§10).

## Decision

### 1. Staff attendance

- **One row per staff member per day** (`staff_attendance`). Status is one of present, late, half day, absent or on leave. Each row records its source (app, manual or leave), the check-in and check-out times, minutes late, minutes worked, and, for an app check-in, the location and its distance from the branch.
- **Shifts** belong to a branch: start and end time, a grace period (default 10 minutes) and the minimum minutes for a full day. Each staff member may be assigned one shift.
  - **Late:** checking in after start plus grace marks the day late.
  - **Half day:** checking out with fewer minutes worked than the full-day minimum marks it a half day.
  - Staff without a shift are only marked present.
- **App check-in:** the staff member checks in and out themselves (`hr.staff_attendance.mark` at `self`). The time is the server's, never the phone's.
- **Geofence**, per branch: a centre, a radius and a mode.
  - `flag`: a check-in outside the radius, or without a location, is recorded and flagged.
  - `require`: such a check-in is refused.
  - A location counts as inside if its distance minus its reported accuracy (capped at 50 m) is within the radius.
  - Only the coordinates of check-ins are stored. Nothing tracks location in between.
- **Manual entry:** branch managers enter or correct a day's register (`hr.staff_attendance.mark` at branch or organisation scope). A manual entry replaces an app entry and is audited. A day covered by approved leave cannot be overwritten: the leave must be cancelled first.
- **Biometric and RFID devices** are Phase 12 integrations. They will write the same rows with a `device` source.

### 2. Leave

- **Leave types** belong to the organisation: a code, a name, paid or unpaid, days per year, the most days carried into the next year, and whether half days are allowed.
- **The leave year** starts in a set month: April by default in India, January in the US.
- **Balances:** each staff member has one balance per paid type per leave year. It holds days granted, days carried over and manual adjustments, against days used. It is created on first use, with the carry-over capped.
- **Counting days:** a request counts working days only, meaning the branch's working weekdays minus holidays. A half day counts 0.5. Requests cannot overlap.
  - **Paid leave** must fit the available balance: granted + carried + adjusted − used − pending.
  - **Unpaid leave** needs no balance and becomes loss of pay in payroll.
- **Approval:** anyone with `hr.leave.approve` covering the staff member's branch or department can approve, except the requester.
  - Approval locks the balance row, checks availability again, and adds to the days used.
  - It writes `on leave` attendance for each working day, notifies the requester, and runs the substitution hook.
  - Cancelling reverses all of this. The requester can cancel until the leave starts; an approver can cancel at any time.
- **Substitution hook:** on approval, the timetable lessons the teacher would have taught on each leave day are counted.
  - Timetable managers get one notification linking to the substitutions page.
  - The leave's cover view lists each lesson and any cover already arranged.
  - Substitute suggestions leave out staff on approved leave that day.

### 3. Pay profiles and salary structures

- **Pay profile** per staff member: payee name and account, the payout mode, and the statutory profile.
  - The account is encrypted at rest. Screens show its last four characters.
  - **India profile:** PF on or off; PF on the full basic or capped at the wage ceiling; ESI on or off; professional-tax state; tax regime; whether a PAN is on file.
  - **US profile:** the W-4 fields (filing status, multiple jobs, dependents, other income, deductions, extra withholding) and the work state.
  - **Not stored:** PAN and SSN numbers. Computation needs neither, and filing goes through the provider.
- **Salary structure:** a dated version per staff member, with monthly lines.
  - Each line has a code, a name, a kind (earning or deduction), an amount, whether it is prorated for unpaid days, and whether it is taxable.
  - In India a `BASIC` earning is required, because PF and similar contributions are based on it.
  - A run uses the latest version effective on or before the last day of the month. Versions are never edited, only superseded: the database refuses updates and deletes.

### 4. The monthly payroll run

**Life of a run:**

```
draft → computing → computed → approved → paying → paid
          ↑            │
          └ recompute ─┘            (cancelled before approval; failed jobs return to draft)
```

- **Scope:** a run covers one month, for one branch or for the whole organisation (which needs organisation scope).
- **Computing** is a data job (`payroll_compute`) in the worker. For each active staff member employed during the month it:
  1. works out the days in the month, the days employed (joining and leaving mid-month), and the **loss-of-pay days**: unpaid leave, days marked absent, half of each half day, and, if set, half a day per N late marks;
  2. prorates each `prorate` earning by payable days ÷ days in the month, rounded to the minor unit; other lines are paid in full;
  3. sends the earnings, the statutory profile and the year-to-date figures to the country's **provider**, 100 staff per call, and stores the provider's employee deductions and employer contributions **as returned**;
  4. writes a draft payslip: gross, the provider's employee statutory total, other deductions, net and the employer total, with every line.
- **Exceptions:** staff with no structure, no pay profile, or a negative net pay get no payslip. They are listed on the run.
- **Year-to-date figures** come from the final payslips of the same tax year: April to March in India, the calendar year in the US.
- **Database guards:**
  - net = gross − statutory − other deductions, and net ≥ 0, as a check constraint;
  - one live (non-void) payslip per staff member per month, as a unique index across runs, so nobody is paid twice for a month by overlapping runs;
  - a final payslip cannot be changed or deleted, by a trigger.
- **Approval** is by a second person: someone with `payroll.run` who did not start the computation. It makes the payslips final and posts one accrual entry:

  | Account                                              | Debit          | Credit                       |
  | ---------------------------------------------------- | -------------- | ---------------------------- |
  | Payroll: salaries (expense)                          | gross          |                              |
  | Payroll: employer contributions (expense)            | employer total |                              |
  | Payroll: net pay payable (liability)                 |                | net                          |
  | Payroll: statutory payable, one per code (liability) |                | employee + employer for code |
  | Payroll: other deductions payable (liability)        |                | other deductions             |

  Staff are notified that their payslip is ready.

- **Paying** creates one `salary` payout per payslip. Each is linked to its payslip, and a unique index allows only one payout that has not failed per payslip.
  - **Outside the platform** (`bypass`): every payout is recorded as paid, debiting net pay payable and crediting the bank.
  - **Through the platform:** each payout debits net pay payable and credits the platform balance. The balance's check constraint refuses the whole payment if the balance is short; nothing is half paid. Payouts go to the gateway after commit, and the existing payout webhooks settle them.
  - A failed payout can be sent again for its payslip.
  - The run is `paid` when every payout is paid.
  - This replaces the per-payout two-person approval of Phase 8 for salaries: the run's approval is the second person.
- **Payslips** are shown in the app and rendered as a PDF on request from the stored lines, so the PDF always matches the final figures. The PDF uses the Latin-only standard fonts, as before.

### 5. Payroll providers (Q6)

- **The `PayrollProvider` interface** (`@edusaas/payroll`): one call with a batch of employees for a country and month. For each employee it returns employee deduction lines, employer contribution lines, the taxable amount, and a provider reference.
- **No recomputation on our side:** the platform never computes statutory amounts for real use. It stores the provider's lines unchanged, and the payslip totals are sums of them.
- **Simulated providers** (`PAYROLL_PROVIDER=simulated`, refused in staging and production, like the log message sender) implement published reference rules, so development and tests get realistic figures:
  - **India:**
    - PF: 12% of basic, capped at ₹15,000 unless "full basic"; employer 12%, split into 8.33% EPS (at most ₹1,250) and the rest to EPF.
    - ESI: 0.75% employee and 3.25% employer when monthly gross is at most ₹21,000.
    - Professional tax: a small table of states.
    - TDS: new regime only, with the standard deduction, slabs, the section 87A rebate with marginal relief, 4% cess, spread over the remaining months; the higher rate without a PAN.
  - **US:**
    - Social Security: 6.2% up to the yearly wage base.
    - Medicare: 1.45%, plus 0.9% above $200,000 year to date (employee only).
    - Federal income tax: the annualised percentage method for 2026, with W-4 adjustments.
    - State: none for states without income tax, otherwise a flat illustrative rate.
  - **Rate tables are dated data.** They are not authoritative: the Indian labour codes and state rules change, which is why the draft decided on providers.
- **What the exit criterion tests:** "Statutory figures match the provider." The integration test sends the same inputs to the provider independently and compares every stored line, and checks the database's sum constraints. A vendor sandbox test replaces the simulated provider once the vendors are chosen.

### 6. Documents and appraisals

- **Staff documents:** the Phase 5 staff documents gain contract, offer-letter and experience-letter categories, and an optional expiry date. The HR page lists contracts that expire within 60 days.
- **Appraisals (basic):**
  - A reviewer with `hr.manage` writes one for a period: a rating of 1–5, strengths, areas to improve and goals.
  - It stays a draft until shared. Then the staff member sees it and acknowledges it, with an optional comment.
  - A shared appraisal can no longer be edited.

### 7. Settings

These are organisation settings:

- leave-year start month
- late marks per half day of loss of pay (0 = off)
- whether days marked absent are loss of pay

Shifts, geofences and leave types are managed with `hr.manage`.

### 8. Scale

- **The 500-staff run** loads staff, structures, profiles, attendance, leave and year-to-date figures with set-based queries. It calls the provider in batches of 100 and writes payslips in chunks.
- **Retries:** the job is retried by the data-job runner. Recomputing replaces only draft payslips.
- **Payment** of 500 payouts posts all ledger entries with one `postMany`.

### 9. Notifications

Four new kinds, in-app and push only (no paid channels, and no amounts in any message):

- `leave_requested` to approvers whose scope covers the staff member
- `leave_decided` to the requester
- `cover_needed` to holders of `substitutions.manage` for the branch, when approved leave falls on days the staff member teaches
- `payslip_ready` to each paid staff member

### 10. Open points for the gate

- **Vendors (Q6):** the Indian payroll-compliance and US payroll-tax providers must be chosen. The simulated figures are reference rules, not filing-grade, and the exit criterion "figures match the provider" holds only against a real sandbox once an adapter exists.
- **Old tax regime (India)** and US state rules beyond a flat rate are left to the provider.
- **Statutory remittance** (paying PF, ESI and TDS to the authorities) and filings are the provider's or the accountant's; the ledger holds the liabilities.
- **Device attendance** is Phase 12.
- **Bank accounts in payouts:** account numbers are encrypted in the pay profile but copied into the payout row, as Phase 8 payouts store them for the gateway.

## Consequences

- **The database guards money:** sums, one payslip per person per month, final payslips that cannot change, one live payout per payslip, and a platform balance that cannot go negative. No code path can pay twice or alter a paid figure.
- **Swapping providers is an adapter:** statutory logic sits behind one interface, so changing provider (or country rules) does not touch payroll. The simulated providers keep development honest but are explicitly not for production.
- **Approval is in one place:** the run's approval replaces 500 individual payout approvals, which keeps payroll usable while preserving two people on every salary payment.
