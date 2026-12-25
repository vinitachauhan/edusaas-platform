# ADR 0002: Tenant isolation with PostgreSQL row-level security

- Status: accepted (with Phase 0)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN §4.2, D11

## Decision

1. **Schemas:** `platform` (control-plane tables, no tenant_id), `app` (tenant tables), `meta` (migration bookkeeping).
2. **Roles:** `edusaas_owner` owns all objects and runs migrations. `edusaas_app` is the runtime role: it owns nothing, has no `BYPASSRLS`, and gets only SELECT/INSERT/UPDATE/DELETE through default privileges.
3. **Tenant context:** `withTenant()` opens a transaction and calls `set_config('app.tenant_id', …, true)` (transaction-local), so context can never leak across pooled connections.
4. **Policies:** every tenant table calls `app.enable_tenant_rls(table)` right after it is created. This enables and **forces** RLS and adds `tenant_id = app.current_tenant_id()` for both USING and WITH CHECK.
5. **Fail closed:** with no tenant set, `app.current_tenant_id()` returns NULL, which matches no rows.
6. **Enforcement:** `pnpm db:check-rls` (run in CI after migrating) fails if any table outside `platform`/`meta` lacks a NOT NULL `tenant_id`, enabled RLS, forced RLS, or a policy.
7. **PostgreSQL 18** locally, in CI and (planned) on RDS. The plan said 16; 18 is the current stable release and supported on RDS.

## Verified by tests (packages/db/test)

Migrations go up, down to zero, and up again. The RLS check passes on protected tables and lists every problem on unprotected ones. Tenant B cannot read or update tenant A's rows. Queries with no tenant return nothing. Writing a row for another tenant is rejected. Context does not leak between pooled transactions. The runtime role cannot disable RLS.

## Consequences

- Cross-tenant jobs (metering, dunning) need an explicit, audited system path. It is designed in Phase 1, not by giving the app role BYPASSRLS.
- Composite foreign keys that include tenant_id are required from Phase 1 on (plan §4.2).
- Migrations ship as TypeScript and run through tsx. A compiled migration runner for production deploys is part of the Phase 13 CI/CD work.
