# Peak events

Some days bring many times the usual traffic at once. Scale out **before** them: autoscaling reacts in minutes, but a results morning peaks in seconds.

| Event                    | When                                                                      | What spikes                                                  | Load-test scenario            |
| ------------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------- |
| Results day              | Term and board results (India: March–May; US: end of each grading period) | Parents reading results and report cards, staff publishing   | results-day reads             |
| Morning attendance       | Every school day, 07:30–09:00 local                                       | Registers saved by every teacher at once                     | attendance per task and burst |
| Fee deadline             | The last days before a due date (often the 10th of the month in India)    | Parents paying online, cashiers recording receipts, invoices | fee invoices, fee deadline    |
| Payroll day              | End of month                                                              | Payroll runs for large schools, staff reading payslips       | payroll 5,000, reads during   |
| Admissions open          | Announced by each school                                                  | Public admission forms                                       | not yet covered               |
| Start of the school year | India: April–June; US: August–September                                   | Imports, new accounts, first sign-ins                        | not yet covered               |

## Before a known peak

1. Add a window to the region's `peak_windows` (tfvars) and apply:
   ```hcl
   peak_windows = [
     { name = "board-results-2027", start = "at(2027-05-12T02:30:00)", end = "at(2027-05-12T14:30:00)", min_tasks = 15 },
   ]
   ```
   The scheduled action raises the API's minimum tasks for the window; autoscaling still adds more above it. Times are UTC: 02:30 UTC is 08:00 IST.
2. Check that the database has headroom: CPU under 50% at the last similar peak, or plan a bigger class a week ahead.
3. No deploys in the window, except fixes.
4. Tell on-call, so the secondary is reachable.

## Numbers so far

The local load suite (`pnpm test:load`; [load/](load/)) meets every target. It runs the real API, worker and PostgreSQL, all on one laptop. Those are not production numbers.

Before launch, the same scenarios must run against staging at production size, and those numbers set `api_min_tasks` and the peak `min_tasks`. The runner (`tests/integration/load/runner.ts`) can call any base URL. The scenarios, though, seed their data and start their own servers, so a staging run needs a seeded staging tenant and the scenarios pointed at its URL. That work is open (go-live checklist).
