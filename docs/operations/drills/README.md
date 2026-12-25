# Restore drills

The draft requires a restore drill every quarter, meeting RPO 15 minutes and RTO 4 hours. Each drill leaves a record here. Cloud drills follow [disaster-recovery.md](../../runbooks/disaster-recovery.md); the local drill is `pnpm dr:drill --out <file>`.

| Date       | Where                   | Scenario                                    | RPO                           | RTO   | Result | Record                                                   |
| ---------- | ----------------------- | ------------------------------------------- | ----------------------------- | ----- | ------ | -------------------------------------------------------- |
| 2026-12-25 | Local (PostgreSQL 18.7) | A: point-in-time restore after a bad delete | 0 rows lost before the target | 8.5 s | Pass   | [2026-12-25-local-pitr.json](2026-12-25-local-pitr.json) |
| 2026-12-25 | Local (PostgreSQL 18.7) | B: primary killed mid-write                 | 14.1 s                        | 7.8 s | Pass   | the same                                                 |
| _due_      | Staging (RDS)           | Quarterly cloud drill                       |                               |       |        | first one before launch (go-live checklist)              |

## The 2026-12-25 local drill

- **What it proves:** the mechanism. A base backup plus archived WAL, replayed to a time or to the end, gives back every committed row up to that point. The per-tenant restore tool then puts one tenant's rows back without touching others (covered by `tests/integration/test/phase13-placement.test.ts`).
- **Scenario A:** 55 rows written, then deleted by mistake. The copy, recovered to the moment before the delete, had all 55 rows and none written after the target. Recovery took 8.5 s.
- **Scenario B:** a writer committed a row every 100 ms; the primary was killed. Recovery from the base backup and archive lost the last 14.1 s of writes. That is bounded by the archive interval: 60 s locally, 5 minutes on RDS. It is well under the 15-minute target either way.
- **What it does not prove:** RDS timings at production size. A restore of a large instance takes much longer than 8 seconds (typically 20–60 minutes, plus WAL replay). The cloud drill measures that.
