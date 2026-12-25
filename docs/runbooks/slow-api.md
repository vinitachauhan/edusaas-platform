# Runbook: slow API

Alarm: `edusaas-production-<region>-api-p95` (p95 response above 1 s for 10 minutes). The targets are pages under 2 s and attendance saves under 1 s at p95. Severity: **SEV3**; SEV2 on a peak day ([peak-events.md](../operations/peak-events.md)).

## Steps

1. **Is it load?** Check the API service's CPU and task count. If the autoscaler is at `api_max_tasks`, raise it with an apply, or set the desired count by hand for now: `aws ecs update-service --cluster edusaas-production-<region> --service api --desired-count <n>`.
2. **Is it the database?** RDS Performance Insights: top SQL by load. One query stands out → [database.md](database.md). CPU over 80% → the same.
3. **Is it one tenant?** Logs Insights, slowest requests by tenant:
   ```
   filter t = "req" and ms > 1000
   | stats count() as slow, pct(ms, 95) as p95 by tenantId, route
   | sort slow desc
   | limit 20
   ```
   A large tenant running a heavy report or export: those run as background jobs and should not slow requests. If one does, it is a bug; note the route.
4. **Is it a background job?** Payroll and result publishing for big tenants run on the worker. If the worker's CPU is high and the API shares the database, the queue can wait: scale the worker, not the API.
5. **Redis (Valkey)?** CPU or memory high slows sessions and rate limits: check the ElastiCache metrics.

## Peak days

Scale out before the peak, not during it. Use the `peak_windows` in the region's tfvars ([peak-events.md](../operations/peak-events.md)).
