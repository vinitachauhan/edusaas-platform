# ADR 0005: Plans, entitlements, subscription billing and self-serve signup

- Status: accepted (Phase 3)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN D5, D9, D10, Q1–Q4, Q7, Phase 3; requirements draft "Subscription and billing", "Currency rules", "Billing requirements", Flow 1, Flow 2

## Context

Phase 3 turns the platform into something a tenant can sign up for and pay for without our team:

- plans, slabs and add-ons priced once in USD
- local prices with daily FX locked per quote, invoice and renewal
- trials and complimentary access
- Razorpay for India and Stripe for the US
- GST invoices and credit notes
- dunning that moves a tenant to read-only and then suspended, and back to active when it pays
- coupons, nightly metering, the owner's billing page, and revenue analytics

D5 places tenant metadata, billing contacts and invoices in the control plane (India). Phase 1 left two hooks:

- an `enabled_modules` column on the regional tenant row, with a `subscription_state` that the request pipeline already checks (Flow 3)
- an entitlements package that maps state to allowed action classes

## Decision

### 1. Billing lives in the control plane; regions hold a copy of the entitlements

The control plane owns all billing tables (`platform.*` in the global database). These are:

- the catalogue
- billing accounts
- subscriptions
- invoices and credit notes
- payments
- FX rates
- coupons
- usage snapshots
- billing events

Whenever a subscription changes, the control plane pushes the tenant's **entitlements** to its region over `POST /internal/v1/platform/tenants/:id/entitlements`. The entitlements are its state, modules, features and limits. The region stores them on `app.tenant`, and the request pipeline checks them without a cross-region call. A push is idempotent and carries a version. The region ignores a push older than the version it holds and accepts an equal one, so the nightly reconcile can repeat a push safely. A nightly reconcile pushes every tenant again.

An admin suspension (Phase 2) stays separate from the billing state. While a tenant is suspended by staff, a billing push updates only `state_before_suspension`. Reactivating then restores the current billing state.

### 2. Our own billing engine; gateways only collect money

We compute prices, proration, tax and invoices ourselves, and use Razorpay and Stripe only for checkout, saved mandates or payment methods, off-session charges, refunds and webhooks. We do not use Razorpay Subscriptions or Stripe Billing as the source of truth. The reasons:

- **Prices** come from one USD list, converted at a rate we lock and must store on every invoice. Neither gateway's subscription product locks FX per cycle from our own rate table.
- **The billed quantity** is a student count we measure nightly (Q1), priced by volume slab (Q2). Those are our rules, not a gateway plan.
- **GST invoice numbers** must be one gap-free series per financial year under our GSTIN. Gateway invoice numbering cannot guarantee that.
- **The state machine** must be identical in both countries (Flow 2).

Gateway calls:

- **Razorpay (India, D9):**
  - first payment through a _registration link_, which sets up UPI AutoPay, a card mandate or an e-mandate (net banking) and takes the first charge
  - renewals with `payments/create/recurring` on the saved token
  - refunds
  - webhooks signed with HMAC-SHA256 (`X-Razorpay-Signature`)
  - Cashfree is not built; D9 chose Razorpay.
- **Stripe (US and other countries):**
  - Checkout Session in payment mode with `setup_future_usage=off_session`
  - renewals as off-session PaymentIntents
  - refunds
  - webhooks signed as `Stripe-Signature: t=…,v1=…` with a 5-minute tolerance
  - Stripe Tax through the Tax Calculations API, with a tax transaction recorded on payment
- **Simulated gateway** (local, dev and test only; refused in staging and production):
  - a hosted checkout page on the control plane with Pay and Decline buttons
  - signed webhooks through the same handler
  - a per-mandate outcome that tests can switch to "decline"
  - It stands in for a gateway whose keys are not set, so the whole flow runs locally.

The Razorpay and Stripe adapters are written against their public REST APIs with `fetch`, so there are no SDK dependencies. **They have not been exercised against live sandbox accounts**: that needs test keys (see `.env.example`). Their request shapes and webhook signatures are unit-tested.

### 3. Prices, slabs, rounding and FX

- **Plans** have:
  - modules (tenant permission modules)
  - features (`period_attendance`, `class_recordings`, `analytics`, `multi_branch`, `custom_domain`, `sso`, `api_access`, `white_label`)
  - limits (students, staff, branches, storage in GB)
  - grace days (past due → read-only), read-only days (read-only → suspended)
  - a minimum number of billed students
- **Plan prices** are rows (plan, cycle, slab_min, slab_max, USD cents per student per cycle). An open-ended or custom slab has no price and is quoted by sales.
- **Slabs are volume-priced:** the slab containing the count sets the per-student price for every student (Q2).
- **Billed students** = max(active students at invoice date, the plan's minimum) (Q1). Until Phase 5 adds yearly enrolment, "active student" is a row in `app.student`.
- **Country profiles** hold:
  - currency and region
  - gateway
  - billing entity
  - tax regime
  - FX source
  - rounding increment and mode
- **Country price overrides** replace a converted unit price with a fixed local one.
- **The local unit price** = round(USD unit × rate, increment, mode). Rounding applies to the per-student unit price, so every line total is a clean multiple. Defaults are ₹1 (nearest) for India and 1 cent for the US; the Super Admin changes them.
- **FX rates** (USD → currency) are imported daily, with a provider interface:
  - `frankfurter` (ECB reference rates, no key) as the fallback the plan allows (Q6)
  - `manual` for rates entered by staff
  - Each rate row stores its date, source and value as an exact decimal.
- **Locking:**
  - quotes, invoices and subscription periods store the rate row and its value
  - a monthly period locks at renewal; an annual period locks for the year
  - proration uses the rate locked for the current period (Q4)

### 4. Subscription lifecycle (Flow 1, Flow 2)

States are those of the draft: `trialing, complimentary, active, past_due, read_only, suspended, cancelled, deleted`.

- **Signup** starts `trialing` on the chosen plan (default Growth) for the trial length (default 21 days, a platform setting; the Super Admin changes it per tenant). No card is needed.
- **Complimentary access** is a grant with an optional end. While one is live the state is `complimentary`. When it ends, the tenant becomes `active` if it has a paid period, otherwise `read_only`. Demo tenants get an open-ended grant.
- **The first payment** converts a trial or complimentary tenant: `active`, and a period starts.
- **Renewal** at the period's end:
  1. Apply any scheduled downgrade.
  2. Count students.
  3. Lock a new rate.
  4. Issue the invoice.
  5. Charge the saved mandate. Success starts a new period. Failure, or no saved method, makes the tenant `past_due`.
- **Dunning:**
  - retries on day 1, 3 and 7 after the due date (a setting), each with email, SMS and WhatsApp to the billing contacts
  - after the plan's grace days: `read_only`
  - after its read-only days: `suspended`
  - Data is never deleted by dunning. Deletion is a data request (Phase 4).
- **Paying at any stage** returns the tenant to `active`.
  - A renewal invoice paid while its period is still running keeps that period, so no free days are added.
  - A renewal invoice paid after its period has already ended (the tenant spent it read-only or suspended) starts a fresh period on the day of payment. Otherwise the tenant would pay for days it could not use.
- **Upgrades** apply at once, prorated: (new recurring amount − old) × remaining fraction of the period, at the period's locked rate. They are charged immediately on the saved method, or through checkout.
- **Downgrades** are scheduled for the next renewal. Moving to a plan whose limits the tenant already exceeds is refused.
- **Cancelling** sets `cancelled`, which keeps full use until the period ends, then `read_only` → `suspended` as in dunning. It can be undone before the period ends.
- **A trial that ends unpaid** goes to `read_only`, then `suspended` after the plan's read-only days. Reminders go out 3 days before the end and at the end.
- **Billing events:** every state change is a `billing_event` row (from, to, reason, at). It feeds churn analytics and the tenant's history.

The clock is a job in the control plane, like the impersonation sweep:

- It runs every `BILLING_TICK_SECONDS` (default 60) under a PostgreSQL advisory lock, so only one instance acts.
- Its steps are idempotent; each acts on rows whose due time has passed.
- It takes `now` as a parameter, so tests move time forward without waiting.
- Daily FX import and nightly metering run from the same job, once per day each.

### 5. Entitlements and limits

`@edusaas/entitlements` gains the plan model:

- modules, features and limits, and a function that combines plan and add-ons into effective entitlements
- a `billing` action class, which stays allowed in every state except `deleted`, so a read-only or suspended tenant can still pay
- `tenant.billing.manage` maps to that class.

The region enforces:

- **Modules and state** on every request, as in Phase 1.
- **The branch and staff limits** when a branch or member is added (`403 plan_limit`).
- **Not the student limit, for now.** Q2 says crossing the plan cap needs an upgrade. The nightly meter flags a tenant over its cap for 7 consecutive nights (Q1), notifies the owner and shows an upgrade prompt. Blocking admissions mid-year is left to the product decision when Phase 5 adds admissions.
- **Over-slab:** a tenant over its slab but within its plan cap sees its next invoice's slab and is not blocked.

### 6. Tax and invoices

- **Billing entities** hold:
  - legal name and address
  - state code
  - GSTIN, LUT ARN, SAC code
  - invoice and credit-note number prefixes
- Each country profile names an entity and a tax regime. Q7 is open, so both US options are built:
  - `gst_in`: India.
    - 18% GST. Place of supply is the customer's state: from the GSTIN's first two digits when they have one, otherwise from their billing address.
    - Same state as the supplier: CGST 9% + SGST 9%. Otherwise IGST 18%.
  - `us_sales_tax`: a US entity, with tax from Stripe Tax.
    - With no Stripe keys, tax is 0 and the invoice says it was not calculated.
  - `export_lut`: the Indian entity billing abroad.
    - Zero-rated IGST under LUT; the invoice states "Supply meant for export under LUT without payment of IGST" and the LUT ARN.
  - The default maps the US to `us_sales_tax`. The Super Admin can switch it.
- **Numbers:**
  - one series per entity, document type and Indian financial year (April–March)
  - format `<PREFIX>/<FY>/<6 digits>`, for example `EDS/2627/000042`
  - at most 16 characters (CGST Rule 46), allocated under a row lock so there are no gaps
  - issued when the document is final: a purchase or upgrade invoice when it is paid (an abandoned checkout leaves no numbered invoice), a renewal invoice on its due date (it is owed whether or not the charge succeeds)
- **Content:** invoices snapshot the supplier and customer (legal name, address, GSTIN), place of supply, SAC, lines, discount, taxable value, tax lines, total, currency, FX rate (row, value, date, source) and the USD equivalent.
- **Validation:** `validateGstInvoice()` checks number format and length, GSTIN format and checksum, place of supply, rate, the CGST/SGST/IGST split, and that the totals add up. It runs when an invoice is issued, so an invalid invoice is never issued. It is also the check behind the exit criterion.
- **Credit notes** reference the invoice, reduce what is due or record a refund through the gateway, and use their own series.
- **Viewing:** invoices are shown as printable HTML, and the browser saves them as PDF. Server-side PDF and GST e-invoicing (IRN, for turnover above ₹5 crore) are not built; e-invoicing is needed before launch if the entity crosses the threshold.

### 7. Coupons

- **Type:** percentage or flat (USD, converted at the invoice's rate).
- **Duration:** once, a number of cycles, or forever.
- **Who can use it:** anyone with the code (campaign), or one tenant only.
- **Limits:** an optional expiry and a maximum number of redemptions.
- One coupon per subscription.
- Partner and reseller codes are later, as the draft says.

### 8. Self-serve signup (Flow 1)

`/signup` in the web app goes through the auth edge, the tenant users' public front door:

1. `POST /v1/signup/start` with the owner's email or mobile number and the country. Signup is open to India and the United States only; the edge picks the region from the country (India → `in`, United States → `us`) and refuses other countries until they are configured. The region stores a `signup_challenge` and sends a 6-digit code. Rate limits apply per identifier and per IP.
2. `POST /v1/signup/complete` with the challenge, the code, and the organisation's details (name, subdomain, org type, timezone, owner name, plan to trial). The region:
   1. verifies and consumes the code
   2. provisions the tenant (Phase 1's one transaction: tenant, branch, default roles, owner membership)
   3. asks the control plane to start the trial (`POST /internal/v1/tenants/:id/subscription`).
      The edge then signs the owner in, as after any first factor, and the browser opens the new organisation.

If the control-plane call fails after provisioning, the tenant still exists in its region's default `trialing` state, and the nightly reconcile creates the missing subscription from the tenant's creation time. Signup never leaves a half-made tenant that cannot be used.

The Admin console's "create tenant" (Phase 2) now also starts a trial, or a complimentary grant for demo tenants.

### 9. Tenant-facing billing

The owner's billing page calls the regional API (`/v1/billing/*`, permission `tenant.billing.manage`). The region forwards to the control plane over the existing service token, adding the tenant id. That keeps one authentication and authorization path for tenant users (Flow 3), and keeps billing data in the control plane.

The page covers:

- plan, state, trial or period dates
- usage against slab and plan cap
- invoices
- the payment method
- billing details (legal name, address, GSTIN)
- choosing or upgrading a plan with a locked quote
- scheduling a downgrade
- cancelling, or undoing a cancellation

### 10. Admin console

New pages:

- **Plans and pricing:** plans, slab prices, add-ons, trial length and dunning settings
- **Countries and FX:** country profiles, overrides, billing entities, rates, "import now", manual rates
- **Coupons**
- **Billing:** invoices, the failed-payment queue, credit notes and refunds, GST report CSV by month
- **Analytics:** MRR, ARR, churn, trial conversion, failed payments, and revenue by plan and org type, in USD with INR alongside

The tenant page gains a subscription panel for:

- extending or shortening the trial
- granting or ending complimentary access
- applying a coupon
- invoices

Every change is in the platform audit log.

## Consequences

- One engine prices and taxes both countries, and every amount, rate and tax decision is stored on the document that used it.
- Billing runs on the control plane's clock. Until Phase 13 adds a leader election service, the advisory lock keeps two instances from double-charging. Charges also carry an idempotency key (invoice id and attempt number) at the gateway.
- Live Razorpay and Stripe behaviour, Stripe Tax amounts and Razorpay mandate types need sandbox keys to verify before launch.
- E-invoicing (IRN) and server-side PDF are deferred. US billing contacts stay in India until Q9 is answered.
