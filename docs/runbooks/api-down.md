# Runbook: API down

Alarm: `edusaas-production-<region>-api-unhealthy` (fewer than 2 healthy API tasks), or the uptime check on `https://<region API>/health` failing. Severity: **SEV1** if a whole region is unreachable.

## First 5 minutes

1. Acknowledge the page. Declare the incident in the incident channel and name yourself incident lead.
2. Status page: "major outage" on the region's components ([status-page.md](status-page.md)).
3. Was there a deploy in the last hour? If so, **roll back first and investigate later**: apply the previous image digests ([production-apply.md](production-apply.md)). The ECS circuit breaker may already be rolling back; check the service events.

## Find the cause

```sh
aws ecs describe-services --cluster edusaas-production-<region> --services api --query 'services[0].events[:10]'
aws ecs list-tasks --cluster edusaas-production-<region> --service-name api --desired-status STOPPED
aws ecs describe-tasks --cluster edusaas-production-<region> --tasks <arn> --query 'tasks[0].stoppedReason'
```

| What you see                                                   | Likely cause and action                                                                                                                                  |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Tasks stop at start with an environment error in the log       | A missing or bad secret or variable (the API validates its environment and exits). Fix the secret, then `aws ecs update-service --force-new-deployment`. |
| `/health/ready` answers 503 `database_down`                    | The shared regional database is unreachable. Go to [database.md](database.md).                                                                           |
| Tasks run but the target group shows them unhealthy            | Security group or health-check change, or tasks out of memory (`OutOfMemoryError` in the stopped reason). Raise memory, or roll back.                    |
| Tasks healthy, but users get errors from CloudFront or the WAF | Check WAF blocked requests (a rule blocking real traffic: set it to count mode) and the certificate's expiry.                                            |
| `/health` OK, but sign-in fails everywhere                     | The auth edge or control plane is down (global stack): same steps on the `global` cluster.                                                               |

## Partial: one dedicated database down

`/health/ready` stays OK while a dedicated database is down: only that tenant gets 503 `tenant_unavailable`. Treat it as SEV2 for that tenant, and go to [database.md](database.md) for that instance.

## After

Resolve on the status page, then write the post-incident review within 5 working days ([on-call.md](../operations/on-call.md)).
