# ADR 0010: Fees, the tenant ledger and payouts

- Status: accepted (Phase 8)
- Date: 2026-12-24
- Builds on: D10 (double-entry ledger), Q8 (payment aggregator check), ADR 0005 (platform billing and gateways), ADR 0009 §5 (fee-dues hold)

## Context

Phase 8 lets an organisation charge fees, collect them and account for every money movement. The draft asks for two collection modes:

- **Bypass:** the organisation's own gateway account, or cash, cheque and bank transfer entered by the Accountant.
- **Through the platform:** money settles to the organisation through the gateway's split-settlement product.

Both modes must land in one ledger, so receipts, dues and reports look the same whichever mode was used. Payouts work the same two ways. A platform payout may never take the organisation's platform balance below zero.

Q8 is still open: collecting and paying out an organisation's money through our account may make us a payment aggregator (RBI) or money transmitter (US). Platform mode is therefore built but stays behind the `fees.platform_mode` feature flag, which is off until legal signs off. Bypass mode is complete without it.

## Decision

### 1. Fee setup

- **Heads.** A fee head is a kind of charge, such as Tuition, Transport or Exam fee.
- **Structures.** A fee structure belongs to one academic year and one class or group. It has instalments, each with a due date, and lines giving an amount per head per instalment. A structure may carry one **late-fine rule**:
  - kind: flat or per day
  - grace days after the due date
  - an optional cap per instalment
- **Publishing.** A structure is edited as a draft. **Applying** it creates one invoice per student per instalment for every active student in the group and its sub-groups. Applying again only adds invoices for students who joined since, so it can safely be repeated. Once invoices exist, a structure's amounts are frozen; a correction is a concession or a cancelled invoice, never a silent change.
- **Money.** Amounts are integer minor units (paise, cents) in the organisation's currency. There is no currency conversion inside an organisation.

### 2. Concessions and scholarships

- **Types.** A concession type is a percentage or a fixed amount, applies to chosen heads (or all heads), and is marked as a concession or a scholarship.
- **Granting.** Giving a student a concession for a year needs `fees.concession.approve`. A person holding only `fees.structure.manage` can propose one, which waits for approval.
- **Effect.** An approved concession lowers the student's open invoices, and the invoices of structures applied later. Invoices already paid are not changed.
- **Limits.** Concessions never take an invoice line below zero. Percentage concessions apply first, then fixed ones.

### 3. Invoices, dues and fines

- **Invoice.** An invoice holds its lines (head, gross, concession), the due date, and the fine levied so far. Status: open, partly paid, paid or cancelled.
- **Fines.** A fine is worked out from the rule and the date. It is levied onto the invoice (made permanent) at the moment a payment is recorded, and by the nightly fee tick. A dues list always shows today's fine. The Accountant can waive a levied fine; the waiver is a ledger entry and is audited.
- **Allocation.** A payment pays the student's oldest due invoices first. Within an invoice, the fine is paid before the fee. The person recording a payment may choose specific invoices instead. Any remainder is held as an **advance** on the student's account and used by the next invoice.

### 4. Payments, receipts and refunds

- **One record.** Every payment, in either mode, is one `fee_payment` row:
  - mode: bypass or platform
  - method: cash, cheque, bank transfer, UPI, card or online
  - its allocations
  - a receipt number
  - an idempotency key: the gateway's payment id for gateway payments, or a client-generated key for manual entries, so a double-click or a replayed webhook records a payment once
- **Receipt numbers.** Numbers are gapless per organisation and financial year (one series across branches, so a number names one receipt), for example `RCT/2026-27/000123`. The counter row is locked in the payment's transaction. The financial year starts in April for India and January elsewhere, and can be changed in settings.
- **Receipt PDF.** The PDF is drawn on request from the stored payment, so it always matches the ledger. It uses the same pdf-lib renderer and Latin-only limitation as report cards (ADR 0009 §6).
- **Cheques.** A cheque payment can later be marked **bounced**. That reverses its allocations and ledger entry, and an optional bounce charge becomes a new invoice line.
- **Refunds.** A refund needs `fees.refund`:
  - It is either sent back through the gateway it came from (own or platform account), or recorded as paid back by hand.
  - It reverses allocations, newest first, so the fee is due again unless the Accountant also cancels the invoice.
  - Every refund is audited (draft §"Immutable audit log": fee refunds).

### 5. The ledger (D10)

- **Structure.** `ledger_entry` is the journal header: kind, source, memo, idempotency key, and the entry it reverses, if any. `ledger_posting` holds its lines: account, signed amount in minor units (debits positive, credits negative), currency.
- **Balance.** A deferred constraint trigger refuses to commit an entry whose postings do not sum to zero per currency.
- **Immutability.** The application role cannot update or delete ledger rows (`revoke update, delete`). Corrections are reversal entries. Tenant deletion still removes them through `purge_tenant`, which runs as the owner.
- **Accounts.** Each organisation gets standard accounts, created on first use:

| Account                                        | Type          |
| ---------------------------------------------- | ------------- |
| Cash in hand                                   | asset         |
| Bank                                           | asset         |
| Gateway clearing (one per own gateway account) | asset         |
| Platform balance                               | asset         |
| Fees receivable                                | asset         |
| Student advances                               | liability     |
| Fee income (one per head)                      | income        |
| Late-fine income                               | income        |
| Concessions                                    | contra-income |
| Scholarships                                   | contra-income |
| Gateway charges                                | expense       |
| Platform fees                                  | expense       |
| Expenses (one per category)                    | expense       |
| Payroll payable                                | liability     |
| Vendor payable                                 | liability     |
| Refunds payable                                | liability     |

- **Postings:**

| Event                                        | Debit                                            | Credit                                                |
| -------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------- |
| Invoice raised                               | Receivable (gross)                               | Fee income per head                                   |
| Concession or scholarship                    | Concessions or Scholarships                      | Receivable                                            |
| Fine levied                                  | Receivable                                       | Late-fine income                                      |
| Fine waived                                  | Late-fine income                                 | Receivable                                            |
| Payment                                      | Cash, Bank, Gateway clearing or Platform balance | Receivable; any excess to Student advances            |
| Own-gateway settlement (from reconciliation) | Bank; Gateway charges                            | Gateway clearing                                      |
| Platform payment fee                         | Platform fees                                    | Platform balance                                      |
| Refund                                       | Receivable                                       | The money account it left from                        |
| Bounce                                       | Receivable                                       | The money account (the original allocations reversed) |
| Expense                                      | Expense category                                 | Cash or Bank                                          |
| Payout                                       | The payable or expense category                  | Cash or Bank (bypass) or Platform balance (platform)  |
| Deposit                                      | Platform balance                                 | Bank                                                  |

- **Reports.** Trial balance, account statements, daily collection and dues all read the ledger and invoices, so a cash payment and an online payment appear in exactly the same rows.

### 6. Gateways

- **Accounts.** A `gateway_account` belongs to the organisation (optionally to one branch). Provider: Razorpay, Stripe or Simulated. Mode: own (bypass) or platform.
- **Own accounts.** The organisation's key and webhook secret are encrypted with AES-256-GCM (the same helper and key as MFA secrets) and never returned by the API. The Accountant registers our webhook URL `/v1/fee-webhooks/{tenantId}/{accountId}` in their gateway dashboard.
- **Platform accounts.** These carry only the connected-account id (Razorpay Route linked account, Stripe Connect account) and use the platform's keys from the environment. Creating one needs the `fees.platform_mode` flag.
- **Paying online.** A parent or student with `fees.pay` chooses invoices. We create a `fee_checkout` and the gateway's hosted payment link carries our checkout id in its notes or metadata. The webhook, verified against the account's own secret and stored raw in `fee_webhook_event` (unique per account and event id), records the payment idempotently. Payments are recorded only from verified webhooks or reconciliation, never from the browser's return.
- **Simulated gateway.** Simulated (local, development and tests) has a hosted page served by the API that signs its webhook exactly like a real gateway. It keeps its own payment records, so reconciliation compares against an independent source.
- **Live testing.** The Razorpay and Stripe adapters follow their published APIs but have not been exercised against live accounts, as with ADR 0005.

### 7. Nightly reconciliation

- **Runs.** The fee tick runs reconciliation for each gateway account for the previous day (organisation time zone), once per account and day, and it can be run again from the screen. It asks the gateway for its settlement report for that day (Razorpay settlement recon; Stripe balance transactions) and compares item by item with our payments and refunds on that account.
- **Outcomes per item:**

| Outcome            | Meaning                                                                                          | Action                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| matched            | same reference and amount                                                                        | the settlement is posted: Bank and Gateway charges against Gateway clearing |
| recovered          | in the report, missing from our records (a lost webhook), and the report carries our checkout id | the payment is recorded now, with source `reconciliation`                   |
| missing_in_records | in the report, missing from our records, without our id                                          | flagged for the Accountant                                                  |
| missing_at_gateway | in our records, not in the report                                                                | flagged                                                                     |
| amount_mismatch    | same reference, different amount                                                                 | flagged                                                                     |

- **Results.** A run's status is `matched` when every item matched or was recovered, else `discrepancies`. Runs and items are kept for audit.

### 8. Expenses and payouts

- **Expenses** are recorded with a category, amount, date, paid-from account, reference and an optional attachment. They post directly.
- **Payouts** cover salaries, vendors and refunds. A payout is created with a payee, purpose, amount and mode, then approved by someone else holding `payouts.approve` (organisation scope). One person may not create and approve the same payout.
  - **Posting.** Approval posts `payout:<id>`: debit a `payout:<purpose>` account (salaries, vendors, refunds and so on, created on first use), credit Bank or Cash (bypass) or Platform balance (platform).
  - **Who sees them.** The payout list needs `ledger.view`. It shows the payouts the viewer may create or approve, so an approver without `payouts.create` still sees what waits for them.
  - **Bypass payouts** are recorded as paid outside the platform on approval, with the bank reference.
  - **Platform payouts:**
    - On approval, the platform balance is debited in the same transaction, using a locked `platform_balance` row with `check (balance_minor >= 0)`. The ledger posting is written in that transaction too.
    - The transfer is then sent through the payout product (RazorpayX / Stripe payouts). Its webhook marks it paid. A failure writes a reversal entry that restores the balance.
    - The row lock serialises concurrent approvals, and the check constraint makes a negative balance impossible even if a code path forgets to look. Draft §4.6 suggested a serialisable transaction; the row lock gives the same guarantee without retry loops.
  - **Deposits** top up the platform balance. In platform mode the organisation transfers money to the gateway's account and the Accountant records the deposit with its reference. The gateway's settlement report confirms it at reconciliation.

### 9. Reminders and fee-dues holds

- **Reminders.** Reminders go to guardians before and after due dates. The default days are 3 before, on the day, and 7 after; the days and channels (in-app, SMS, email) are settings. They use the Phase 6 notification queue, with one dedupe key per invoice, stage and guardian, so a reminder is never sent twice. The Accountant can also send reminders now to everyone on a defaulter list.
- **Fee-dues holds.** On a result set, "Withhold for overdue fees" creates `fee_dues` holds (ADR 0009 §5) for students with an overdue balance, when the organisation's hold setting is on. "Release paid" removes the fee holds of students who have since paid. Holds stay manual decisions per set, not automatic on publish, so an Accountant's late entry cannot silently change a published result.

### 10. Reports and exports

- **Fee reports** (`fees.reports.view`): daily collection by day, method, mode, head and collector; dues as at a date; defaulters (overdue by at least N days and at least a given amount); concessions given.
- **Finance reports** (`ledger.view`): trial balance, account statement, platform balance and history, reconciliation runs.
- **Exports** (`finance.export`):
  - CSV everywhere
  - Excel (xlsx, using the existing writer)
  - Tally XML for India, as vouchers: Receipt for fee payments, Payment for expenses, payouts and refunds, Journal for invoices, concessions and fines
  - Exports run synchronously for ranges up to 366 days.

### 11. Permissions and plan

- **Permissions.** The Phase 1 catalogue is used unchanged: `fees.*` for setup, collection, concessions, refunds, paying and reports, and `ledger.view`, `expenses.manage`, `payouts.create`, `payouts.approve`, `finance.export` for finance. Branch scope covers a branch's structures, students, payments and expenses.
- **Ledger scope.** The ledger is organisation-wide: branch-scoped viewers see entries whose source is in their branch.
- **Plans.** The `fees` module is in every plan. The `finance` module (ledger, expenses, payouts, exports) is in the Enterprise plan seed (Phase 3). Fee payments always post to the ledger whatever the plan, so upgrading shows complete books.

### 12. Isolation

- Every table has forced RLS and composite tenant keys.
- The webhook route is public, but it resolves the tenant from the path and runs in that tenant's RLS context, and it verifies the signature with that account's secret before anything is stored beyond the raw event.

## Consequences

- An organisation can run fees entirely in bypass mode today. Platform collection, platform payouts and deposits switch on per organisation with one flag after Q8 is cleared.
- Every money movement is in one balanced, append-only ledger. Reports and receipts cannot disagree with it.
- Real gateway behaviour (settlement report formats, payout webhooks) must be checked against sandbox accounts before the first live organisation.
