# Support inbound email (ADR 0006 section 2, built in Phase 13): SES receives mail for
# the support domain, stores the raw message in S3 and invokes a Lambda that posts it,
# signed, to the control plane (packages/inbound-email). Runbook:
# docs/runbooks/inbound-email.md.
#
# SES receives mail only in some regions; pick one that does. Raw messages are kept
# 30 days so a failed one can be replayed, then expire.

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
}

variable "name" {
  description = "Name prefix, e.g. edusaas-production-inbound"
  type        = string
}

variable "domain" {
  description = "The support mail domain (MX points at SES), e.g. support.<base domain>"
  type        = string
}

variable "endpoint_url" {
  description = "https://<control plane>/v1/support-hooks/email"
  type        = string
}

variable "secret_arn" {
  description = "Secrets Manager ARN holding SUPPORT_INBOUND_SECRET (the control plane's copy)"
  type        = string
}

variable "lambda_zip" {
  description = "Path to the zipped packages/inbound-email/dist/lambda/handler.mjs"
  type        = string
}

variable "activate_rule_set" {
  description = "Make this the account's active SES receipt rule set in the region (only one can be active)"
  type        = bool
  default     = true
}

variable "retention_days" {
  type    = number
  default = 30
}

variable "alarm_topic_arn" {
  type    = string
  default = null
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  prefix = "raw/"
  tags   = { Project = "edusaas", Component = "inbound-email" }
}

# --- Domain -------------------------------------------------------------------

resource "aws_ses_domain_identity" "support" {
  domain = var.domain
}

# --- Raw message store ----------------------------------------------------------

resource "aws_s3_bucket" "raw" {
  bucket_prefix = "${var.name}-"
  tags          = local.tags
}

resource "aws_s3_bucket_public_access_block" "raw" {
  bucket                  = aws_s3_bucket.raw.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "raw" {
  bucket = aws_s3_bucket.raw.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "raw" {
  bucket = aws_s3_bucket.raw.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = var.retention_days
    }
  }
}

data "aws_iam_policy_document" "raw" {
  statement {
    sid       = "SesPutsMail"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.raw.arn}/${local.prefix}*"]
    principals {
      type        = "Service"
      identifiers = ["ses.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
  statement {
    sid       = "TlsOnly"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.raw.arn, "${aws_s3_bucket.raw.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "raw" {
  bucket = aws_s3_bucket.raw.id
  policy = data.aws_iam_policy_document.raw.json
}

# --- Lambda -------------------------------------------------------------------

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  name               = var.name
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "lambda" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.raw.arn}/${local.prefix}*"]
  }
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [var.secret_arn]
  }
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.lambda.arn}:*"]
  }
}

resource "aws_iam_role_policy" "lambda" {
  role   = aws_iam_role.lambda.id
  policy = data.aws_iam_policy_document.lambda.json
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 30
  tags              = local.tags
}

resource "aws_lambda_function" "inbound" {
  function_name    = var.name
  role             = aws_iam_role.lambda.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "handler.handler"
  filename         = var.lambda_zip
  source_code_hash = filebase64sha256(var.lambda_zip)
  timeout          = 30
  memory_size      = 256
  environment {
    variables = {
      INBOUND_BUCKET     = aws_s3_bucket.raw.bucket
      INBOUND_PREFIX     = local.prefix
      INBOUND_ENDPOINT   = var.endpoint_url
      INBOUND_SECRET_ARN = var.secret_arn
    }
  }
  depends_on = [aws_iam_role_policy.lambda, aws_cloudwatch_log_group.lambda]
  tags       = local.tags
}

# SES invokes asynchronously; Lambda retries a failed invocation twice.
resource "aws_lambda_function_event_invoke_config" "inbound" {
  function_name                = aws_lambda_function.inbound.function_name
  maximum_retry_attempts       = 2
  maximum_event_age_in_seconds = 21600
}

resource "aws_lambda_permission" "ses" {
  statement_id   = "AllowSesInvoke"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.inbound.function_name
  principal      = "ses.amazonaws.com"
  source_account = data.aws_caller_identity.current.account_id
}

# --- Receipt rule -------------------------------------------------------------

resource "aws_ses_receipt_rule_set" "main" {
  rule_set_name = var.name
}

resource "aws_ses_active_receipt_rule_set" "main" {
  count         = var.activate_rule_set ? 1 : 0
  rule_set_name = aws_ses_receipt_rule_set.main.rule_set_name
}

resource "aws_ses_receipt_rule" "support" {
  name          = "support"
  rule_set_name = aws_ses_receipt_rule_set.main.rule_set_name
  recipients    = [var.domain]
  enabled       = true
  scan_enabled  = true
  tls_policy    = "Require"

  s3_action {
    bucket_name       = aws_s3_bucket.raw.bucket
    object_key_prefix = local.prefix
    position          = 1
  }

  lambda_action {
    function_arn    = aws_lambda_function.inbound.arn
    invocation_type = "Event"
    position        = 2
  }

  depends_on = [aws_s3_bucket_policy.raw, aws_lambda_permission.ses]
}

# --- Alarm --------------------------------------------------------------------

resource "aws_cloudwatch_metric_alarm" "errors" {
  count               = var.alarm_topic_arn == null ? 0 : 1
  alarm_name          = "${var.name}-errors"
  alarm_description   = "Inbound support email failing. Runbook: docs/runbooks/inbound-email.md"
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.inbound.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

# --- Outputs ------------------------------------------------------------------

output "dns_records" {
  description = "Records to create at the DNS provider for the support domain"
  value = {
    mx                = "10 inbound-smtp.${data.aws_region.current.region}.amazonaws.com"
    verification_name = "_amazonses.${var.domain}"
    verification_txt  = aws_ses_domain_identity.support.verification_token
  }
}

output "raw_bucket" {
  value = aws_s3_bucket.raw.bucket
}

output "function_name" {
  value = aws_lambda_function.inbound.function_name
}
