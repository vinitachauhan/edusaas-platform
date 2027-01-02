# ADR 0016: Canteen

- Status: proposed (2027-01-02, awaiting the Phase 14 gate)
- Date: 2027-01-02
- Plan reference: IMPLEMENTATION_PLAN Phase 14, D14–D16, Q14–Q17. Added at the owner's request; not in the requirements draft.

## Context

Schools, colleges, coaching institutes and tuition academies often run a canteen. The owner asked for it on 2027-01-02. The plan reads that as **a canteen module inside each organisation**. A canteen operator signing up as its own kind of customer (Q17) is not part of this phase.

A canteen touches three things that are already sensitive:

- **Money held for children.** Prepaid balances are money the school owes back until it is spent.
- **Health data.** Allergies and diets.
- **A lunch rush.** Hundreds of sales in minutes, on counter Wi-Fi that may drop.

Every decision below follows from those three. D14–D16 and the suggested answers to Q14–Q17 were accepted at the Phase 14 go-ahead.

This version records the design as built. Where it differs from the plan, the difference and the reason are given.

## Decision

### 1. Items, menus and settings

- **Items** belong to a branch. Each has:
  - a name (unique per branch, case-sensitive) and a category
  - a price, with tax included
  - a food type: veg, egg, non-veg or not food
  - what it contains, from a fixed list of allergens and diet markers
  - a tax rate in basis points
  - an "available" switch for marking it sold out

  The name and category are free text. Parents can block any category by name.

- **D16: stock.** An item may be linked to a consumable inventory item of the same branch (Phase 12). Only linked items reduce stock. Each sale issues a stock movement noted `canteen_sale:<id>`, and a void returns exactly those movements. Cooked food has no recipes or ingredient costing.
- **Menus** are set per branch, per date and per meal slot (breakfast, morning break, lunch, evening snack, dinner), with an optional pre-order cut-off and an optional cap per item.
  - The counter can sell any available item, whether or not it is on the menu. The menu is for pre-orders and the kitchen list.
  - A menu item cannot be removed while someone has pre-ordered it.
- **Settings** are per organisation:
  - payment mode: prepaid or postpaid (D14)
  - offline allowance
  - low-balance alert level
  - what happens to pre-orders nobody collects: charge or refund
  - whether parents get an alert for each purchase

### 2. The counter and the allergy and diet check

- **Finding the buyer.** The counter looks a person up by card UID, admission or employee number, or name.
  - A card reader in keyboard mode types the UID. The same field takes a scanned ID-card code.
  - The result shows the photo (a signed URL), balance, spend today, allergies, diet and any pre-orders waiting.
  - A sale can also be "walk-in": cash, no name.
- **The check** is a pure function in `@edusaas/domain` (`dietConflicts`). It compares what each item contains, and its food type, with the person's allergies and diets:
  - Vegetarian refuses non-veg and egg food types, and meat or fish contents.
  - Vegan also refuses milk.
  - Jain also refuses onion, garlic and root vegetables.
  - Halal refuses pork and alcohol.
  - No beef, no pork and no egg refuse what their names say.
  - An item of type "not food" never clashes.
- **A clash is refused** with `409 diet_conflict` and the list of clashes. Staff can sell anyway only by giving a reason. The sale then stores which clashes were overridden, and the audit log gets `canteen.diet_override`.
  - A pre-order placed by a parent or student never overrides a clash: they must choose other food.
  - An offline sale (section 4) was already handed over at the counter, so the server records an automatic reason instead of refusing it.
- **Who sees allergies.**
  - On the student profile, allergies follow the same rule as medical notes. Viewing a record that has either one is audited (`student.medical_viewed`).
  - The counter sees them only for the person being served, with `canteen.sell`.
  - Parents see their own children's.
  - Allergies and diets are structured fields (`student.allergies`, `student.diets`). Medical notes stay as free text.

### 3. Money: wallets, entries and the ledger

- **A wallet belongs to one student or one staff member, in one branch and one currency.** Its balance changes only through `canteen_wallet_entry` rows:
  - A database trigger applies each entry to the balance.
  - Entries can never be updated or deleted: `edusaas_app` has no UPDATE, DELETE or TRUNCATE on the table.
  - Online, the trigger refuses any debit that would take the balance below zero. It checks inside the same transaction, under the row lock, so racing counters cannot overdraw. The integration test runs 20 sales at once against one wallet.
- **Every money movement is posted to the tenant ledger (Phase 8) in the same transaction.** Posts are idempotent, keyed by source. New accounts:
  - `canteen_wallets`, a liability: money owed back until spent
  - `canteen_revenue`, income
  - `canteen_tax_payable`
  - `canteen_receivable`: offline sales that went past the allowance

| Event                  | Debit                                       | Credit                              |
| ---------------------- | ------------------------------------------- | ----------------------------------- |
| Top-up                 | Cash, bank or gateway clearing              | Canteen wallets                     |
| Sale from wallet       | Canteen wallets                             | Canteen sales (net) and canteen tax |
| Cash sale              | Cash                                        | Canteen sales and tax               |
| Unpaid offline sale    | Canteen receivable                          | Canteen sales and tax               |
| Settling an unpaid one | Cash or canteen wallets                     | Canteen receivable                  |
| Refund to payer        | Canteen wallets                             | Cash or bank                        |
| Void                   | the original posting, reversed (`reverse:`) |                                     |

- **Tax is inside the price** (Q16): tax = round(amount × rate / (10,000 + rate)). The default rate is 0. The accountant sets a rate per item.
- **Postpaid (D14).** When the organisation is postpaid, students can also buy "on the fee account". These sales post nothing until billing.
  - Billing (`POST billing/run`, up to a date) makes one fee invoice per student under a "Canteen" fee head, through the same `addModuleCharge` path that library fines and transport fees use (Phase 12).
  - Revenue is then booked by the fee invoice, not by the canteen accounts.
  - A billed sale cannot be voided; it is corrected on the fee account.
- **The proof.** Each night (and on demand from the reports), per currency, three sums must agree:
  - the wallet balances
  - the sum of all wallet entries
  - the ledger's `canteen_wallets` liability

  The result is stored in `canteen_balance_check`, and a disagreement is logged as an error for the alarms.

- **Q14: a closed-system wallet.** No transfers between people and no cash-out. The only way money leaves a wallet is a purchase or a refund to the payer (`canteen.refund`, a sensitive permission that no API key may hold). When a student leaves, the office refunds the balance. **Counsel must confirm** this for both countries before launch: an RBI closed-system prepaid instrument in India, and state unclaimed-property law in the US. This is row L8 of the go-live checklist.
- **Q17: contractors.** When a contractor runs the canteen, the school collects the money and pays the contractor through recorded payouts (Phase 8, bypass mode). Nothing canteen-specific was built for this.

### 4. Top-ups and offline counters

- **At the office.** The accountant records cash, UPI, card or bank transfer. The top-up:
  - is idempotent by key
  - gets a receipt number from the fee receipt series
  - notifies the guardian
- **Online: own gateway only.** A parent tops up through the organisation's own payment account (Phase 8 bypass mode). There is no platform collection for canteen money, even after the Q8 flag is enabled, because holding stored value for others adds regulatory weight the fee flow does not carry.
  - The top-up reuses `fee_checkout` with `purpose = 'canteen_topup'`. `student_id` is now optional; a check keeps it required for fee checkouts.
  - Gateway webhooks credit the wallet exactly once, by gateway reference.
  - Phase 8 reconciliation now covers canteen top-ups: a payment missing from our side is recovered from the settlement report, and one missing at the gateway is listed.
  - _Plan change:_ the plan mentioned monthly meal plans billed through fee invoices. Postpaid billing (section 3) covers that case, so no separate meal-plan object was built.
- **Offline counters (D15).** The counter page keeps three things in the browser's `localStorage`:
  - the branch's items
  - a roster of wallet holders (name, code, card UID, balance, allergies, diets)
  - a queue of sales made while offline

  When a request fails with a network error, the counter:

  1. finds people in the roster
  2. runs the same allergy and diet check locally and asks for a reason on a clash
  3. queues the sale with its idempotency key and the time it was sold

  When the connection returns (the `online` event, or "Send now"), it sends the queue to `POST sales/sync`. Each sale runs in its own transaction, so one bad sale does not hold up the rest. A replayed key returns the first result, so each sale is recorded exactly once.

- **The offline allowance.** A synced wallet sale may take the balance down to minus the allowance. The default is ₹100 in India and $5 elsewhere, and the organisation can change it.
  - Past the allowance, the sale is recorded as **unpaid** (canteen receivable) rather than refused: the food was already handed over.
  - The office settles unpaid sales in cash or from the wallet.
  - _Plan change:_ the plan said a shortfall is "taken from the next top-up". Settlement is an explicit office action instead, so a parent's top-up is never silently swallowed, and the receivable stays visible in the reports.
- **Roster privacy.** The roster holds health data on a shared device. It is keyed by organisation and branch, replaced each time the counter opens online, and holds nothing beyond what the counter shows online. It stays on the device after sign-out, so that a counter can restart without a network. That is an accepted risk: organisations should use managed devices for counters. Clearing it on sign-out is a possible later change, at the cost of offline restarts.

### 5. Pre-orders and the canteen clock

- **Placing an order.** A parent (for a child) or a student (for themselves) orders from a menu before its cut-off.
  - The order is paid at once from the wallet, or goes on the fee account when the organisation is postpaid.
  - It is stored as a sale linked to a `canteen_preorder`, so wallet controls, the diet check and the caps all apply.
  - Cancelling before the cut-off voids the sale, and the money goes back to the wallet.
- **The kitchen and the counter.** The kitchen list (`menus/:id/prep`) gives totals per item and who ordered what. At the counter, a person's waiting orders appear, and "Hand over" marks them collected.
- **The clock** (`CanteenClockService`, every `CANTEEN_TICK_SECONDS`, default 3,600) finds tenants with work through the definer function `app.canteen_tick_tenants(date)`, as the other clocks do. For each tenant it:
  - closes past menus, applying the "nobody collected" rule: charge (the order stays) or refund (the sale is voided)
  - writes the day's balance check

  Both steps are idempotent.

### 6. Controls, notifications, reports, permissions and load

- **Parents' controls** (`canteen.order` on the child, or `canteen.manage`): a daily spending limit and blocked categories or items. The counter refuses a sale that breaks a control with `409 wallet_control` and the reasons. Staff cannot override a control; parents change it.
- **Notifications** (Phase 9 channels):
  - `canteen_topup`
  - `canteen_purchase`, when the organisation turns purchase alerts on
  - `canteen_low_balance`, at most once a day per wallet
- **Reports:**
  - sales by payment method and status
  - best sellers
  - top-ups by method
  - total wallet balance, with how many wallets are below zero
  - unpaid sales
  - diet overrides
  - the balance-check history

  The Tally export picks up canteen entries because they are ordinary ledger postings. A parent's statement is the wallet history on their canteen page.

  _Plan change:_ CSV and Excel export of the canteen reports, stock used and pre-order uptake are not built. The kitchen list gives per-menu uptake, and the inventory screens (Phase 12) show stock movements. These can be added if organisations ask.

- **Plan.** A new module `canteen`, in Enterprise by default like the other Stage C modules. The migrations add it to the Enterprise plan and to existing Enterprise tenants.
- **Permissions:**

| Permission        | Scopes                                         | Held by (templates)                                 |
| ----------------- | ---------------------------------------------- | --------------------------------------------------- |
| `canteen.view`    | tenant, branch, self, children                 | manager, accountant, canteen staff, families, staff |
| `canteen.order`   | self, children                                 | students, parents, staff self-service               |
| `canteen.pay`     | self, children                                 | parents, staff self-service                         |
| `canteen.sell`    | tenant, branch                                 | canteen staff                                       |
| `canteen.manage`  | tenant, branch (sensitive)                     | manager                                             |
| `canteen.collect` | tenant, branch (sensitive)                     | accountant                                          |
| `canteen.refund`  | tenant, branch (sensitive, never an API key's) | accountant                                          |
| `canteen.reports` | tenant, branch                                 | manager, accountant                                 |

The new role template **Canteen staff** holds `canteen.sell`, `canteen.view` and `org.structure.view` at branch scope, for schools, colleges, coaching institutes and tuition academies. The organisation owner holds everything at tenant scope, as before.

- **Isolation.** All twelve new tables are tenant tables with forced RLS. The cross-tenant suite covers every canteen route.
- **Load.** `tests/integration/load/peak.load.ts` has a lunch-rush scenario:
  - 1,000 wallet top-ups first
  - then 1,000 sales from ten tills across five counters, in a closed loop (harder than the planned 1,000 in 20 minutes), mixed with wallet reads
  - sales must stay under 1 s at p95, and the balance check must agree afterwards

  On the development laptop (API, database and load generator on one machine), the 1,250 requests took 23.7 s with no errors, p50 197 ms and p95 237 ms. The balance check agreed.

## Consequences

- The canteen reuses the fee ledger, receipts, gateway, reconciliation, fee invoices, notifications, inventory, audit and RLS. It adds no new money path. What it adds is the wallet, with its append-only entries and the nightly proof.
- Health data now reaches a counter device, both online and in the offline roster. That is the main new risk, and it is accepted for safety at the counter.
- The closed-wallet reading (Q14) is a legal assumption until counsel confirms it. Until then, organisations in a country counsel has not cleared should not be offered the module.
- Not built:
  - canteen operators as their own customers (Q17)
  - NSLP free and reduced-price meals (Q15: schools record a school-paid meal plan, with no eligibility data)
  - recipe costing (D16)
  - transfers between wallets
