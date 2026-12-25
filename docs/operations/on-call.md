# On-call

Target: 99.9% monthly uptime per region (about 43 minutes of downtime a month). Schools use the product from about 07:00 to 22:00 local time, which covers India (IST) and US hours (ET to PT). That is most of the day, so on-call follows the sun.

## Rota

| Shift (UTC)   | Covers                     | Primary       | Secondary     |
| ------------- | -------------------------- | ------------- | ------------- |
| 00:30 – 12:30 | India school day           | _to be named_ | _to be named_ |
| 12:30 – 00:30 | US school day, India night | _to be named_ | _to be named_ |

- One week per person per rotation, handed over on Monday at the shift change.
- **Primary** acknowledges within 5 minutes and leads. **Secondary** is paged if the primary has not acknowledged in 10 minutes, and joins any SEV1.
- An engineering lead is the escalation for every SEV1, and decides on rollbacks the on-call engineer is unsure about.
- At least four people are needed for a sustainable rota (two per shift, each on call one week in four). Fill in the names before launch (go-live checklist).

## Severities

| Severity | Meaning                                                                                        | Response                                                         |
| -------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| SEV1     | A region down, data exposed across tenants, data loss, or payments wrong for many schools      | Page now, any hour. Status page in 15 minutes. Lead + secondary. |
| SEV2     | A core flow broken for many (sign-in, attendance, fees, results) or one Enterprise tenant down | Page now. Status page in 15 minutes.                             |
| SEV3     | Degraded (slow, a non-core feature broken), or one small tenant affected                       | Next working hours, unless it is a peak day.                     |
| SEV4     | Cosmetic, or a risk with no impact yet                                                         | A ticket.                                                        |

**A suspected cross-tenant data exposure is always SEV1**, and it also starts the breach process: the security contact and counsel are told at once, because DPDP and US state laws set notification deadlines.

## Paging

CloudWatch alarms → SNS topic (`alarm_topic_arn`) → the paging tool → the person on call. Uptime checks from outside AWS on `/health` for each region, the auth edge and the web app page the same way. Every alarm description links its runbook:

| Alarm                      | Runbook                                    |
| -------------------------- | ------------------------------------------ |
| `*-api-unhealthy`          | [api-down.md](../runbooks/api-down.md)     |
| `*-api-5xx`                | [api-errors.md](../runbooks/api-errors.md) |
| `*-api-p95`                | [slow-api.md](../runbooks/slow-api.md)     |
| `*-db-cpu`, `*-db-storage` | [database.md](../runbooks/database.md)     |

Other runbooks: [production-apply](../runbooks/production-apply.md), [disaster-recovery](../runbooks/disaster-recovery.md), [restore-one-tenant](../runbooks/restore-one-tenant.md), [tenant-move](../runbooks/tenant-move.md), [status-page](../runbooks/status-page.md).

## During an incident

1. Acknowledge. Open an incident channel, and name the incident lead (the primary, unless handed over).
2. Status page within 15 minutes for SEV1 and SEV2 ([status-page.md](../runbooks/status-page.md)).
3. **Mitigate first:** roll back, scale out, or turn a feature off. Find the root cause after.
4. Keep a timeline in the channel: what was seen, what was done, when.
5. Hand over explicitly at shift change: state, actions in flight, next update time.

## After

- A blameless post-incident review within 5 working days for every SEV1 and SEV2: the timeline, impact (tenants, duration), root cause, what went well, and actions with owners and dates.
- Actions are tracked like any other work. A repeat of the same cause is a sign the action was not done.

## Handover checklist (each Monday)

- Open incidents and their next steps
- Deploys planned this week, and any peak events ([peak-events.md](peak-events.md))
- Alarms that fired and were noisy: tune them or fix the cause
- The paging tool reaches the new person (send a test page)
