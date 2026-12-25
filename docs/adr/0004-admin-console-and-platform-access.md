# ADR 0004: Admin console backend, platform staff access, impersonation and break-glass

- Status: accepted (Phase 2)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN D3, D5, §4.3 (platform roles), Phase 2; requirements draft "Platform roles" and "Super Admin console"

## Context

Phase 2 builds the internal Admin console and adds the tenant sign-in screens that Phase 1 left out. The draft requires:

- eight platform roles plus custom roles
- MFA for every platform user, with SSO recommended
- impersonation that has a ticket reference, a reason, a time limit, a banner and an entry in the tenant's audit log, and needs Support Lead approval
- break-glass data access for developers, approved by a Super Admin or an SRE lead, that expires on its own and is logged
- feature flags by plan, org type, tenant or percentage
- staff never working from the tenant app

The plan's repo layout has `apps/admin` (Next.js) but no backend for it.

## Decision

### 1. A separate control-plane API: `apps/control-plane`

- It is a NestJS service on the global database (port 4400 locally, `admin-api.<domain>` in production), with its own runtime role `edusaas_control`.
- **Why a new app, and not routes in the auth edge.** The edge is public and answers every sign-in on the platform. The console holds the most powerful permissions we have. Keeping them apart limits the damage from a flaw in either one, and lets the console run behind stricter network rules (VPN/IP allow-list in Phase 13).
- The edge's role `edusaas_edge` cannot read staff, flags, impersonation or audit tables. The control plane can read `tenant_directory` and the person directory, and change only `tenant_directory.status`.
- Control plane → region calls use their **own** service token (`CONTROL_PLANE_SERVICE_TOKEN`) and their **own** Ed25519 signing key (`CONTROL_ASSERTION_*`). A leaked edge secret therefore cannot start impersonation or reach the regions' platform endpoints, and the reverse holds too.

### 2. Platform staff identity

- Staff are **not** persons. They live in `platform.staff`, in the control plane (D5), with their own sessions (`platform.staff_session`, cookie `eds_staff`). A staff session is never accepted by a regional API.
- Accounts are **invite only**. Accepting an invite means setting a password (or linking Google/Microsoft) **and** enrolling TOTP. The account is usable only after that.
- **MFA on every sign-in**, with no exceptions:
  - methods: TOTP, a passkey, or a one-use recovery code
  - SSO replaces the password but not our second factor, because we cannot verify the identity provider's MFA
- Sessions last 12 hours at most and end after 60 minutes idle. Sign-ins are rate-limited per IP and per email.

### 3. Platform permissions and roles

- The catalogue lives in `packages/permissions/src/platform.ts` (`platform.*`). It has the eight templates from the draft:
  - Super Admin
  - Platform Admin
  - Billing/Finance
  - Support Lead
  - Support Agent
  - Developer
  - DevOps/SRE
  - Sales/Onboarding
- Permissions for areas built in later phases (plans, billing, tickets, announcements, analytics, data requests) are declared now, marked with their phase, so the templates are complete. Endpoints arrive with those phases.
- **No platform permission reads tenant personal data.** Staff reach it only through impersonation or break-glass (§4.3 of the plan).
- **Escalation rule.** To give or take away a role, a staff member must hold every **privileged** permission in it. Privileged means power over staff and roles, pricing, plans and settings, billing changes, production flags, approving impersonation or break-glass, discounts, deletion and data requests. A Platform Admin can therefore appoint Support Agents and Sales staff, but not Support Leads, Finance or Super Admins. That matches the draft: "manage support staff", but cannot "change platform roles".
- **Guards:**
  - The Super Admin system role cannot be edited, disabled or deleted.
  - At least one active Super Admin must remain.
  - Staff cannot change their own roles.

### 4. Impersonation

1. **Request.** A staff member with `platform.impersonation.request` submits tenant, target user, ticket reference, reason and duration (5–60 minutes, default 30).
   - The target is entered as the email or phone number from the ticket. The control plane stores only its HMAC and a masked form, and resolves it to a person through the global directory.
2. **Approval.** A different staff member with `platform.impersonation.approve` approves or rejects it (Support Lead or Super Admin). **Nobody can approve their own request.** An approval must be used within 60 minutes.
3. **Start.** The requester starts the session.
   - The control plane signs a 60-second assertion: issuer `edusaas-control-plane`, audience `region:xx`, kind `impersonation`, the person, the tenant, the staff id and name, the ticket, and `endsAt`.
   - The region turns it into a session that:
     - works **only for that tenant**
     - has a **hard expiry at `endsAt`** (the time box starts at start, not at approval)
     - cannot use account settings
     - cannot use permissions of the `export` action class (the draft: agents cannot export tenant data)
4. **Audit.**
   - The tenant's audit log gets `impersonation.started` (staff name, ticket, reason, end time) and `impersonation.ended`.
   - Every action taken during the session is written with actor type `impersonation` and the staff id.
   - The platform audit log records each step.
5. **Banner.** `/v1/me` and `/v1/tenant` return the impersonation details, and the web app shows a banner that cannot be dismissed, with the time left and an "End session" button.
6. **End.** The session ends when the requester ends it, when the time limit passes, or when the approver or a Super Admin revokes it. Ending it revokes the regional session at once, through an internal call.

### 5. Break-glass

- **Request.** A staff member with `platform.breakglass.request` (Developer, SRE) asks for access to one tenant for 15–240 minutes, giving a reason and an incident or ticket reference.
- **Approval.** A different staff member approves it: anyone with `platform.breakglass.approve`, which the Super Admin and DevOps/SRE templates have. That covers "Super Admin or SRE lead". Again, nobody can approve their own request.
- **While active**, the requester can open the console's personal-data views for that tenant: the member directory now, more views in later phases.
  - Each view is fetched from the tenant's region through a control-plane-only internal endpoint and is never cached.
  - It is written to the platform audit log (`breakglass.accessed`, with what was viewed).
- Without an active grant, those endpoints answer **403 `breakglass_required`** to every role, the Super Admin included. The grant expires on its own.

### 6. Feature flags

- `platform.feature_flag` has a key, a description, an environment-wide default and an archived flag. `platform.feature_flag_rule` holds rules by tenant, plan, org type or percentage, each with on/off and a priority. The most specific rule wins: tenant, then plan, then org type, then percentage, then the default.
- **Percentage rollout** is stable per tenant: `sha256(flagKey:tenantId) mod 100 < percent`.
- Regions fetch the evaluated flags for a tenant from the control plane (`GET /internal/v1/tenants/:id/flags`) and cache them for 30 seconds. `/v1/tenant` returns them as `features`, and `FeatureFlags.isOn()` is available to every module.
- `platform.flags.manage` works in every environment. `platform.flags.manage_nonprod` (Developers) is refused when `APP_ENV=production`, as the draft requires.

### 7. Tenant sign-in screens and new sign-in methods

- **Screens.** The web app (`apps/web`) has sign-in, two-step verification, the tenant switcher, a tenant home page and security settings.
  - The browser calls the edge and the regional APIs directly, with credentials included (CORS allow-list, the `x-eds-csrf` header on writes).
  - Tokens stay in httpOnly cookies and are never placed in JavaScript storage.
  - Regional cookies are named per region (`eds_session_in`, `eds_session_us`), because local ports share one cookie jar.
- **Passkeys (WebAuthn).**
  - They work as a second factor, for both tenant users (stored in the home region) and staff (stored in the control plane).
  - RP ID: the tenant app's registrable domain (`localhost` locally); the admin domain for staff.
  - Library: `@simplewebauthn/server` and `@simplewebauthn/browser`.
  - Signing in with a passkey alone (passwordless) is deferred; it needs discoverable credentials and account selection across regions.
- **Recovery codes.**
  - Ten codes from a 32-character alphabet, each worth 50 bits, shown once and stored as SHA-256. They are high-entropy and single-use, so a slow hash adds nothing.
  - Each can be used once in place of TOTP or a passkey. Generating new codes replaces the old ones.
- **Google and Microsoft sign-in (OIDC).**
  - It is handled at the edge for tenant users and at the control plane for staff. Library: `openid-client`.
  - Authorization code flow with PKCE, state and nonce. The id_token must carry a verified email (Microsoft: the `email` claim, or `preferred_username` for organisation accounts).
  - It signs in **existing accounts only**, matched by the HMAC of the email. It does not create accounts.
  - The second factor still applies wherever the account has one or a role requires one.
  - A provider is enabled only when its client id and secret are configured, and the sign-in screens show only the enabled providers.

## Consequences

- One more deployable in the global stack (Terraform module `control-plane` gains the service in Phase 13). Locally, `pnpm dev` starts it.
- Staff and tenant identities never mix, so a staff session can never reach tenant data except through an assertion that is audited and limited in time.
- Ending an impersonation early depends on the control plane reaching the region. If that call fails, the hard expiry still applies, and the end call is retried.
- Expiry of an impersonation that nobody ended is written to the tenant audit log when the session is next used, or by the control plane’s sweep (every `SWEEP_INTERVAL_SECONDS`, default 30), which closes overdue sessions, revokes their regional sessions and writes the tenant audit entry. It may move to the worker’s scheduler in Phase 3.
- Testing OIDC needs no real Google or Microsoft account: the integration tests run a local OIDC provider (signed id_tokens, discovery, JWKS).
