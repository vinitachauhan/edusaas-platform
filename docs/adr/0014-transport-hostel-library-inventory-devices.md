# ADR 0014: Transport, hostel, library, inventory and device integrations

- Status: accepted (2026-12-25, at the Phase 13 go-ahead)
- Date: 2026-12-25
- Plan reference: IMPLEMENTATION_PLAN Phase 12, Q5; draft §14–16, §6 (attendance modes), stage C integrations

## Context

The draft asks for:

- **Transport (§14):** routes, stops, vehicles and drivers; assigning students to routes; transport fees. Live bus location from a driver PWA or a GPS device; pickup and drop alerts to parents.
- **Hostel (§15):** rooms, beds, allocation, hostel fees, attendance and a visitor log.
- **Library and inventory (§16):** catalogue, issue and return, fines; stock of assets and consumables, with purchase entries.
- **Devices (§6, stage C):** biometric and RFID attendance devices. Q5 was answered "ship biometric devices and inventory in Phase 12".

Exit criteria: bus location updates reach parents within the agreed latency; a device adapter posts attendance through the same guarded API.

**No latency was ever agreed.** This ADR proposes one (§2). It has to be accepted at the gate.

What earlier phases already give us:

- **Permissions** (Phase 1): `transport.view|manage|track`, `hostel.view|manage`, `library.view|manage`, `inventory.manage`. These are Enterprise modules.
- **Student and staff attendance** (Phases 6 and 11), with sources `scan` and `device`.
- **Fee invoices and the ledger** (Phase 8), including `FeesService.addInvoice` for one-off charges.
- **Notifications** (Phase 9).
- **The visitor log** (Phase 9).
- **Redis** in staging and production (Phase 2 rate limits; Phase 5 queues).

## Decision

### 1. Devices are principals in the same pipeline

A device (a biometric terminal, an RFID reader or a GPS tracker) holds a key: `edd_<prefix>_<secret>`.

- **Storage:** the key is shown once at registration and stored only as a SHA-256 hash. It can be rotated or revoked.
- **Request:** the device, or the adapter in front of it, calls the normal API with `Authorization: Device <key>` and `X-Tenant-Id`.
- **Authentication:** the pipeline guard accepts a device key only on routes marked `@DeviceAllowed()`. Any other route answers 401 to a device key. The guard looks up the key by hash in the tenant, refuses revoked keys, and records `last_seen_at`.
- **Identity:** the guard builds a session and member for the device in place of a person:
  - Session: `userId` = device id, `amr: ['device']`, `device: {id, kind, branchId, vehicleId}`.
  - Grants: an attendance device gets `attendance.mark` and `hr.staff_attendance.mark`, both at its branch. A GPS device gets `transport.track` at self.
- **The usual checks then apply:** the route's plan entitlement and subscription state, the route permission, and the handler's scope check on the loaded resource. A device is never MFA-gated; its key is its factor.
- **Audit:** entries record `actor_type = 'device'`, with the device id as the actor and its name in metadata. `TenantDb.run` sets that actor type for device requests.

Device punches go through the same guarded pipeline as a person's request, so that path has no shortcut into the database:

- `POST /v1/devices/punches`: one route for an attendance terminal's batch (up to 500 punches). The route needs `attendance.mark`, and only an attendance device may call it (a person gets `device_only`, a GPS tracker is refused by the grant check). It resolves each code at the device's branch, then:
  - a student's punch goes to the same `AttendanceService.save` used by the register, which checks `mayMark`, the lock time and the working day, and queues alerts. The source is `device`. A register past its lock answers `register_locked` for that punch.
  - a staff member's punch is checked against `hr.staff_attendance.mark` and the `hr` plan entitlement, then goes through the same day rules as the app's check-in (`HrService.applyDevicePunch`): the first punch is the check-in, the last the check-out, with shift and late marking. The source is `device`.
- `POST /v1/transport/positions`: GPS fixes. The route needs `transport.track`. The driver PWA posts here too.

**Codes:** a device reports the number the person is enrolled under on it (an RFID card or fingerprint ID). `device_enrolment` maps `(branch, code)` to a student or a staff member. Admission numbers and student scan codes also resolve, so a school can start without enrolling anyone.

**Duplicates and retries:** every raw punch is kept in `device_punch`, unique on `(device, code, punched_at)`. A retried batch is answered "duplicate" per row and changes nothing. A code that resolves to no one is answered `unknown_code` and stays listed for the admin to fix.

**The adapter** is `packages/devices`:

- **Parsers:**
  - ZKTeco-style ATTLOG lines (`id<TAB>time<TAB>status…`)
  - CSV exports
  - OsmAnd/Traccar HTTP query strings for GPS trackers
- **`DeviceClient`:** batches up to 500 punches, retries with backoff on network errors and 5xx, never retries a 4xx, and keeps idempotency on the server side.
- **CLI:** `edusaas-device push --file attlog.dat` for an on-premise bridge PC.

The integration test posts through this client.

**Not done:** a vendor push protocol (for example ZKTeco ADMS or iclock) that terminals speak natively. A small bridge, or the CLI on a timer, sits between the terminal and the API. The adapter's parsers are the seam where a vendor protocol plugs in.

**Not tested on real hardware:** no physical terminal or GPS tracker was available. The parsers are tested against documented sample formats.

### 2. Live bus location and the latency target

**Trip lifecycle:**

- A trip is one run of a route in one direction (pickup or drop) on one day.
- The driver starts it in the driver PWA (`/transport/drive`), or a transport manager starts it for a GPS-tracked vehicle.
- At most one trip per route, direction and day can be running.

**Position updates:**

- The PWA uses `navigator.geolocation.watchPosition`. It posts a fix every 5 s while moving (every 30 s when stationary), queues fixes while offline, and sends them in order when back online.
- The server stores each fix in `trip_position` and keeps the latest on the trip row.
- **Stop detection:** a fix within a stop's radius marks that stop as arrived. Leaving the radius marks it as departed.

**Alerts to parents:**

- **Approaching:** when the bus arrives at the stop before a child's stop (or the trip starts, for the first stop), that child's parents get `bus_approaching`.
- **Boarding:** the driver or attendant marks each child boarded or dropped in the PWA, and the parents get `bus_boarding` with the event. An RFID reader on the bus can post the same events.
- Alerts are deduplicated per trip, stop and student.

**Delivery to the parent's screen:**

- `GET /v1/transport/trips/:id/stream` is a server-sent event stream. The web client reads it with `fetch` streaming so the tenant header and cookie go with it.
- Each position is published to an in-process hub. When `REDIS_URL` is set, it is also published on a Redis channel, so every API instance pushes it to its own listeners.
- If the stream drops, the client polls `GET /v1/transport/trips/:id/live` every 10 s.

**Proposed target, for agreement at the gate:**

- **End to end:** the p95 time from a driver-app fix to the parent's screen is at most 10 s on normal mobile data (a 5 s send interval plus network plus server).
- **Server side:** the p95 time from accepting a fix to writing it to every open stream is at most 1 s.

Only the server-side figure can be measured in CI: the Phase 12 test does. The end-to-end figure needs a field test with a real phone on a real bus.

**Privacy:**

- Parents see the live position only while a trip is running, only for their own child's route, and never the history.
- Positions are kept for 30 days. The worker prunes older rows.
- A driver shares location only while a trip they started is running.

### 3. Transport data and fees

- **Vehicles:** registration number, capacity and kind.
- **Routes:** each route has a vehicle, a driver (staff), an optional attendant, and a fee per billing period.
- **Stops:** an ordered list per route, each with coordinates, a radius, pickup and drop times, and an optional fee that overrides the route's (distance slabs).
- **Assignments:** one active assignment per student (a partial unique index), with a stop and a direction (`both`, `pickup` or `drop`).

**Billing:**

- "Bill period" on a route raises one fee invoice per active assignment through `FeesService.addInvoice`. The fee head is "Transport", created on first use. The ledger entries are the same as for any invoice.
- `transport_charge`, unique on `(assignment, period_label)`, makes billing a period twice a no-op. Parents pay these invoices in the fee module like any other.

### 4. Hostel

- **Structure:** hostels (boys, girls or mixed, with a warden) contain rooms, which contain beds.
- **Allocation:** one active allocation per student and one per bed. Both are database-guarded by partial unique indexes.
- **Fees:** each room carries a fee per period. Billing works as in §3: fee head "Hostel", with `hostel_charge` unique on `(allocation, period_label)`.
- **Roll call:** night or morning, per hostel per day. Each allocated student is marked present, absent or on leave. A student marked absent notifies their parents (`hostel_absent`).
- **Visitors:** these use the existing visitor log. `visitor.hostel_id` marks hostel visits, and the hostel screen lists them. Recording one needs `hostel.manage` at the hostel's branch.

### 5. Library

- **Catalogue:**
  - Titles (title, authors, ISBN, publisher, year, subject).
  - Copies under each title, each with an accession number unique in the tenant and a status (available, on loan, lost or withdrawn).
- **Settings:** loan days, the maximum open loans per borrower, the fine per overdue day and a fine cap. Each tenant has one set.
- **Loans:**
  - A borrower is a student or a staff member, exactly one of the two.
  - Each copy can be on loan at most once (a partial unique index).
  - Issuing respects the maximum number of loans.
- **Fines:**
  - Returning a copy late computes the fine: days overdue × the rate, capped.
  - For a student, the fine becomes a fee invoice with the head "Library fine", so it is paid and accounted like any fee.
  - For staff, the fine is recorded and settled outside the system.
  - A librarian can waive a fine before it is invoiced, with a reason that is audited.
  - Marking a copy lost closes the loan and can charge a replacement amount the same way.
- **Students and parents** see their own or their children's loans and due dates (`library.view` at self or linked children).

### 6. Inventory

- **Items:** each item is an asset or a consumable, with a unit, an optional SKU, a reorder level and `on_hand`.
- **Stock changes:** only movements change stock: purchase, issue, return, adjust or dispose. A trigger applies each movement to `on_hand`, and the column is checked `>= 0`, so the database refuses negative stock even under concurrent issues.
- **Purchases:** a purchase entry records the supplier, invoice number, date and lines (item, quantity, unit cost). It adds purchase movements and posts one balanced ledger entry:
  - Dr: `expense:supplies` (consumables) or `fixed_assets` (assets).
  - Cr: bank, cash or `accounts_payable`.
- **Reorder:** the item list flags items at or below their reorder level.

### 7. Roles

These new role templates are seeded into new tenants (institutions only). The Phase 12 migration also adds them to existing tenants:

- **Driver:** `transport.track` and `transport.view` at self. A driver sees and runs only their own routes.
- **Transport manager:** `transport.manage`, `transport.view` and `devices.manage`, at branch.
- **Warden:** `hostel.manage`, `hostel.view` and `visitors.manage`, at branch.
- **Librarian:** `library.manage` and `library.view`, at branch.

The three managing roles also hold `students.view` (to pick riders, residents and borrowers) and `org.structure.view` (branch names for their screens). They do not get `staff.view`. A transport manager chooses a route's driver and attendant from `GET /v1/transport/crew`, which lists only the names and employee numbers of active staff at one branch. A librarian can issue to staff only if their role also holds `staff.view`; otherwise the desk issues to students only.

`devices.manage` is a new sensitive permission (module core, at tenant or branch). It is added to existing Org Owner roles and to the Manager template.

### 8. Notifications

There are three new kinds:

- `bus_approaching` and `bus_boarding`: to the student's guardians, in app and by push, with deduplication keys per trip.
- `hostel_absent`: to guardians.

## Consequences

- **Positive:**
  - Devices cannot reach anything a person with the same narrow grants could not. Revoking a key cuts the device off at once.
  - Every fee raised by transport, the hostel or the library is an ordinary invoice in the ledger.
- **Negative:** the SSE stream holds a connection per watching parent. The API needs keep-alive-friendly load balancer timeouts (the stream sends a comment every 20 s). This is noted for the Phase 13 load test.
- **Open:**
  - The latency target in §2 needs agreement.
  - Real terminals and trackers are untested.
  - Native vendor protocols (ADMS or iclock, Teltonika binary) need a bridge, which is not built.
  - Map tiles: the parent view draws the route as a schematic line of stops with the bus between them. It uses no third-party map provider, so it sends no location data to one. Adding a map provider later is a product and privacy decision.
