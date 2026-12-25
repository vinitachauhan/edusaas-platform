# Runbook: support inbound email

How mail to the support domain becomes a ticket: SES receives it → stores the raw message in S3 (kept 30 days) → invokes the Lambda (`packages/inbound-email`) → the Lambda posts a signed JSON body to the control plane (`POST /v1/support-hooks/email`) → a ticket, or a reply on an existing one. Terraform: `modules/inbound-email`, enabled by `inbound_email` in the global stack's tfvars.

## Setting it up

1. Generate the shared secret (`openssl rand -base64 48`) and store it once in Secrets Manager. The control plane reads it as `SUPPORT_INBOUND_SECRET`, and the Lambda reads the same ARN.
2. Build the Lambda: `pnpm --filter @edusaas/inbound-email build`. Then apply the global stack with `inbound_email` set ([production-apply.md](production-apply.md)).
3. Create the DNS records from the `inbound_email_dns` output: the MX record for the support domain, and the `_amazonses` TXT verification record. Wait for SES to show the domain as verified.
4. Only one SES receipt rule set can be active per region and account. If the account already has one active in that region, set `activate_rule_set = false` and add the rule to the existing set instead.
5. Send a test email from an outside address. A ticket should appear in the Admin console within a minute.

## Alarm: `edusaas-production-inbound-errors`

The Lambda failed after its retries, or keeps failing. Its log (`/aws/lambda/edusaas-production-inbound`) has one line per message: the SES message id and an outcome. It never logs addresses or content.

| Log or error                                | Cause and action                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `Support endpoint answered 5xx`             | The control plane is down or failing: [api-down.md](api-down.md) for the global stack. Then replay the messages (below). |
| `Support endpoint answered 401` (`refused`) | The two copies of the secret differ. Make the control plane and Lambda read the same ARN, and restart the control plane. |
| `refused` with 400                          | A message the endpoint rejects (an odd sender address). Nothing to replay; reply to the sender by hand if it looks real. |
| AccessDenied on S3 or Secrets Manager       | IAM changed: re-apply the stack.                                                                                         |

Outcomes `spam`, `virus`, `automatic` (auto-replies, bounces, bulk mail) and `no_sender` are dropped by design and are not errors.

## Replaying messages

Raw messages stay in the bucket (`raw/<SES message id>`) for 30 days. To replay one after an outage, invoke the function with a minimal SES event. The control plane recognises a message it has already seen, so replaying is safe:

```sh
aws lambda invoke --function-name edusaas-production-inbound --region <region> \
  --cli-binary-format raw-in-base64-out \
  --payload '{"Records":[{"ses":{"mail":{"messageId":"<id>"},"receipt":{"recipients":["help@support.<base domain>"]}}}]}' out.json
```

Put the address the message was sent to in `recipients` (the `To` line of the raw message in the bucket). A reply goes to `support+<token>@…`, and that token threads it onto its ticket. Find the ids of the failed messages in the Lambda log, or by listing the bucket for the outage window.
