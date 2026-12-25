# ADR 0003: Identity federation across regions, and the authorization rules

- Status: accepted (Phase 1)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN D4 (regional identities federated at a global auth edge), Flow 3, Phase 1

## Context

Tenants live in one data region (India or US) and their personal data must stay there. One person can still belong to tenants in both regions. For example, a parent can have one child at an Indian school and another at a US coaching centre. The draft asks for a single sign-in and a tenant switcher.

The draft also asks for:

- roles that combine (a Vice Principal who also teaches Maths in one section)
- scoped permissions
- Class Representatives whose extra powers a Class Teacher grants
- an audit trail of every permission change

## Decision

### 1. Global person, regional accounts

- **Control plane** (global database, schema `platform`). It holds no personal data and has these tables:
  - `person`: a global id and a home region.
  - `person_identifier`: HMAC-SHA256 of each normalised email or phone number, keyed with `IDENTIFIER_PEPPER`.
  - `person_region`: the regions where the person has accounts.
  - `tenant_directory`: tenant id, region, subdomain and status.
  - `edge_session`.
- **Regions** (schema `identity`). `user_account` holds the name, email and phone, keyed by the global person id. Password hashes (argon2id) and TOTP secrets (AES-256-GCM) exist **only in the home region**, the region where the person was first created.
- A regional API creates an account by asking the control plane to resolve or create the person from identifier HMACs. The same email in a second region therefore links to the same person, and the control plane never sees the email itself.

### 2. Sign-in flow

1. **First factor at the edge.**
   - A password is checked by the home region.
   - A one-time code is sent and checked by whichever region holds that identifier, home region first.
   - Unknown identifiers get decoy answers: a decoy challenge id, the same 401 and equal timing.
2. **MFA, always at the home region.** If a confirmed TOTP factor exists, the edge gets a short `mfa_required` token. The TOTP code is verified at home, with replay protection by time step.
3. **Edge session.** An opaque token, stored hashed, with `amr` (pwd/otp/totp).
4. **Per-region assertion.**
   - The edge signs a 60-second Ed25519 JWT (`aud=region:xx`, `sub=personId`, `amr`, one-use `jti`).
   - The client exchanges it at that region's `POST /v1/auth/session` for a regional session (bearer token or `eds_session` cookie).
   - Regions record each `jti` and refuse replays.
5. **Tenant switcher.** The edge asks every region in `person_region` for the person's memberships (`/internal/v1/persons/:id/memberships`). It returns them with each region's API URL. A region that does not answer is listed in `unavailableRegions` instead of failing the whole list.

Edge ↔ region calls carry a shared `x-internal-token` until Phase 13 replaces it with mTLS/IAM.

### 3. Request pipeline (Flow 3)

Steps run in this order:

1. internal token (internal routes only)
2. session, plus a CSRF header for cookie writes
3. tenant, from the `X-Tenant-Id` header or the subdomain
4. membership: **404 if the caller is not an active member**
5. MFA, if any of the caller's roles requires it
6. entitlement: plan module and subscription state
7. permission held somewhere
8. in the handler, scope against the loaded record

A record outside the caller's scope gives 403 only inside a tenant the caller belongs to. Other tenants' records give 404, because row-level security never returns them.

### 4. Authorization rules

- **Union of grants.** A member's grants are the union of every role assignment (role × scope) plus active delegations. Each grant keeps its own scope. A VP at branch scope who teaches Maths in 8A gets VP permissions across the branch and teacher-only permissions (for example marks entry) only in 8A Maths.
- **Scopes**: tenant, branch_set, branch, department, group, subject_in_group, self, linked_children.
  - Groups form a tree (class → section; programme → semester → course; batch), and a grant on a group covers its descendants.
  - **self** and **linked_children** cover a record only when the record's _own_ group is in the person's or child's group chain. This stops a sibling section, which shares an ancestor, from matching.
- **Sensitive permissions** are a fixed list in the catalogue: money, payroll, exports, roles, members, audit, data export and the like.
- **Escalation rule.** Giving or removing a role assignment needs two things:
  - `members.manage` over the target scope. For self and linked_children assignments, holding it anywhere is enough.
  - Every **sensitive** permission the role grants, held by the giver for that scope.

  Non-sensitive permissions can be given without being held, so a Principal can appoint teachers without holding marks entry themselves.

- **Lockout guard.** After any role or assignment change, at least one active member must still hold `roles.manage` and `members.manage` at tenant scope.
- **Class Representative delegation.**
  - Only `delegable` permissions (attendance.mark, notices.post) can be delegated.
  - They can go only to a Class Representative of that group.
  - They can never exceed what the grantor holds for that group.
  - Removing the Class Representative role revokes the delegations.
  - `delegations.manage` exists at tenant, branch and group scope, so owners and branch heads can oversee and revoke.
- **MFA by role.** Role templates Org Owner, Principal and Accountant (and any custom role marked `requires_mfa`) need an MFA-verified session for every tenant request. Users can enrol through `/v1/me/mfa/totp/*`.

### 5. Audit

`app.audit_log` is append-only, enforced by a trigger. Rows are written only through the SECURITY DEFINER function `app.append_audit`. It takes a per-tenant advisory lock and chains `hash = sha256(prev_hash ‖ canonical row)`. `app.verify_audit_chain()` returns the first broken sequence number. `identity.security_event` (sign-ins, MFA, password changes) is append-only too.

## Consequences

- Personal data stays in its region. The control plane holds only HMACs, ids and routing data, so losing it reveals no emails or phone numbers. Rotating `IDENTIFIER_PEPPER` needs a re-key job, which is planned for Phase 13.
- Sign-in depends on the home region for MFA. If that region is down, people who live there cannot complete MFA, even for tenants in the other region. This is accepted for now. Recovery codes are proposed for Phase 2.
- Changing someone's home region (data residency moves) is a manual runbook until it is needed.
- The 404 vs 403 rule is tested by a cross-tenant suite. The suite reads every tenant route from controller metadata, so a new route without a fixture fails CI.
- The edge holds the only signing key. Key rotation (two public keys accepted during overlap) is planned for Phase 13.

### Deferred, with owner phase

| Item                                                                                                                       | Phase                                        |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Tenant sign-in, MFA enrolment and switcher screens; WebAuthn/passkeys; recovery codes; tenant staff SSO (Google/Microsoft) | 2 (proposed, to confirm at the Phase 1 gate) |
| Enterprise SAML/OIDC per tenant                                                                                            | later (Enterprise plan)                      |
| Redis-backed rate limits at the edge (regions already use Redis when `REDIS_URL` is set)                                   | 13                                           |
| mTLS/IAM between edge and regions instead of the shared token                                                              | 13                                           |
| Branch-filtered member and audit lists                                                                                     | 5                                            |
| SMS/WhatsApp/email providers for one-time codes (DLT templates in India)                                                   | 3 and 9                                      |
