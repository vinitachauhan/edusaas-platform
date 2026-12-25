# Runbook: API errors (5xx)

Alarm: `edusaas-production-<region>-api-5xx` (more than 50 server errors a minute for 5 minutes). Severity: **SEV2**; SEV1 if a core flow is broken for everyone (sign-in, attendance, payments).

## Steps

1. Acknowledge, and check whether a deploy happened in the last hour. If so, **roll back** ([production-apply.md](production-apply.md)) and investigate after.
2. Open error reporting for the region and sort by new issues. The top issue is usually the cause. Every event has the route and error code, and no personal data.
3. Narrow it down:
   - **One route or module:** a bug. If it blocks a core flow, turn off the feature with a flag if there is one, or roll back.
   - **One tenant:** check whether it is in maintenance (`app.tenant_route.maintenance`), or on a dedicated database that is down (503 `tenant_unavailable`).
   - **Everything, with database errors:** [database.md](database.md).
   - **Payment gateway errors:** check the gateway's status page. Payments are idempotent, so parents can retry safely once it recovers; post on the status page.
4. 503 `tenant_maintenance` is expected during a tenant move or restore, and is not an incident.

## Useful queries

CloudWatch Logs Insights on `/edusaas/production/<region>/api` (the access log: one JSON line per request with `method`, `route`, `status`, `ms`, `tenantId`):

```
filter t = "req" and status >= 500
| stats count() as errors by method, route
| sort errors desc
| limit 20
```

## After

A post-incident review for any SEV1, and for a SEV2 that lasted more than 30 minutes.
