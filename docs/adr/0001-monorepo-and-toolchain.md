# ADR 0001: Monorepo and toolchain versions

- Status: accepted (with Phase 0)
- Date: 2026-12-23
- Plan reference: IMPLEMENTATION_PLAN D1, D2, D8

## Context

The plan chose a TypeScript monorepo: NestJS API and workers, Next.js apps, pnpm + Turborepo. When Phase 0 started, the latest releases included TypeScript 7 (the native Go compiler), pnpm 12, Next.js 16, NestJS 12, Kysely 0.29 and Vitest 5.

## Decision

- **pnpm 12 + Turborepo 2.** Install scripts are blocked by default. Each package that needs one is reviewed and listed under `allowBuilds` in `pnpm-workspace.yaml`, with a comment on what its script does.
- **TypeScript pinned to 6.0, not 7.** typescript-eslint supports `<6.1`, and the Next.js, Nest CLI and tsup declaration builds use the TypeScript JS API, which TypeScript 7 does not offer yet. Revisit when typescript-eslint supports 7.
- **tsup 8.5, not 9.** tsup 9 requires Node ≥ 22.18, and some developer machines run 22.13. CI and production run **Node 24 LTS**.
- **Shared packages are built** to ESM + CJS by tsup, so the CommonJS Nest apps and the ESM Next.js apps consume the same output. `turbo dev` builds dependencies first.
- **Kysely 0.29**, whose migration API lives in `kysely/migration`. A small `UrlMigrationProvider` loads migration files by file URL, because raw Windows paths are not valid ESM specifiers.
- **NestJS 12 with the SWC builder.** Vitest uses `unplugin-swc` so decorator metadata works in tests.

## Consequences

- Developers should move to Node 24 to match CI. `.nvmrc` says 22 only so current machines keep working. Raise it once everyone has moved.
- A new dependency with an install script fails `pnpm install` until someone reviews it. This is intended (supply-chain safety).
