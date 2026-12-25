# Redis, the ECS cluster, the API behind an ALB with AWS WAF, the worker, scaling
# for peak events, and alarms (ADR 0015 sections 6, 7 and 9).

resource "aws_elasticache_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_elasticache_replication_group" "main" {
  replication_group_id       = local.name
  description                = "${local.name} queues, rate limits, live fan-out"
  engine                     = "valkey"
  engine_version             = "8.0"
  node_type                  = var.redis_node_type
  num_cache_clusters         = local.production ? 2 : 1
  automatic_failover_enabled = local.production
  multi_az_enabled           = local.production
  subnet_group_name          = aws_elasticache_subnet_group.main.name
  security_group_ids         = [aws_security_group.data.id]
  at_rest_encryption_enabled = true
  kms_key_id                 = aws_kms_key.data.arn
  transit_encryption_enabled = true
  snapshot_retention_limit   = 3
  tags                       = local.tags
}

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enhanced"
  }
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "app" {
  for_each          = toset(concat(["api", "worker", "migrate"], [for k in keys(var.dedicated_worker_database_urls) : "worker-${k}"]))
  name              = "/edusaas/${var.environment}/${var.region_code}/${each.key}"
  retention_in_days = 90
  kms_key_id        = aws_kms_key.data.arn
  tags              = local.tags
}

# --- Load balancer -----------------------------------------------------------

resource "aws_lb" "api" {
  name                       = "${local.name}-api"
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  drop_invalid_header_fields = true
  enable_deletion_protection = local.production
  idle_timeout               = 120 # SSE streams (live transport, notifications) reconnect after this
  tags                       = local.tags
}

resource "aws_lb_target_group" "api" {
  name        = "${local.name}-api"
  port        = 4000
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  # A draining task keeps its requests this long (the API drains for 15 s first).
  deregistration_delay = 30
  health_check {
    path                = "/health/ready"
    matcher             = "200"
    interval            = 10
    healthy_threshold   = 2
    unhealthy_threshold = 2
    timeout             = 5
  }
  tags = local.tags
}

resource "aws_lb_listener" "https" {
  count             = var.certificate_arn == null ? 0 : 1
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

# --- AWS WAF (OWASP Top 10 baseline, ADR 0015 section 7) ---------------------

resource "aws_wafv2_web_acl" "api" {
  name  = "${local.name}-api"
  scope = "REGIONAL"
  default_action {
    allow {}
  }

  dynamic "rule" {
    for_each = {
      AWSManagedRulesAmazonIpReputationList = 10
      AWSManagedRulesCommonRuleSet          = 20
      AWSManagedRulesKnownBadInputsRuleSet  = 30
      AWSManagedRulesSQLiRuleSet            = 40
    }
    content {
      name     = rule.key
      priority = rule.value
      override_action {
        none {}
      }
      statement {
        managed_rule_group_statement {
          vendor_name = "AWS"
          name        = rule.key
          # Uploads (documents, imports, media) are larger than the 8 KB body rule allows;
          # the API limits and checks them itself.
          dynamic "rule_action_override" {
            for_each = rule.key == "AWSManagedRulesCommonRuleSet" ? ["SizeRestrictions_BODY"] : []
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.key
        sampled_requests_enabled   = true
      }
    }
  }

  # A blunt per-address ceiling above the API's own limits (sign-in, keys, devices).
  rule {
    name     = "per-ip-rate"
    priority = 50
    action {
      block {}
    }
    statement {
      rate_based_statement {
        limit              = 3000
        aggregate_key_type = "IP"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "per-ip-rate"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-api"
    sampled_requests_enabled   = true
  }
  tags = local.tags
}

resource "aws_wafv2_web_acl_association" "api" {
  resource_arn = aws_lb.api.arn
  web_acl_arn  = aws_wafv2_web_acl.api.arn
}

# --- Task roles --------------------------------------------------------------

data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${local.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

locals {
  all_secret_arns = distinct(concat(
    values(var.app_secrets),
    values(var.migration_secrets),
    values(var.dedicated_worker_database_urls),
  ))
}

data "aws_iam_policy_document" "execution_secrets" {
  count = length(local.all_secret_arns) > 0 ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = local.all_secret_arns
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  count  = length(local.all_secret_arns) > 0 ? 1 : 0
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets[0].json
}

resource "aws_iam_role" "app" {
  name               = "${local.name}-app"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "app" {
  statement {
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:ListBucket"]
    resources = [aws_s3_bucket.storage.arn, "${aws_s3_bucket.storage.arn}/*"]
  }
  statement {
    actions   = ["kms:Encrypt", "kms:Decrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "app" {
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.app.json
}

# --- Services ----------------------------------------------------------------

locals {
  common_env = merge(var.app_environment, {
    APP_ENV        = var.environment
    COOKIE_SECURE  = "true" # the apps refuse to start without it in staging or production
    ACCESS_LOG     = "true" # JSON request lines for Logs Insights (docs/runbooks/slow-api.md)
    REGION         = var.region_code
    STORAGE_DRIVER = "s3"
    STORAGE_BUCKET = aws_s3_bucket.storage.bucket
    STORAGE_REGION = data.aws_region.current.region
  }, local.media_env)
  # Live classes (media.tf): the API talks to this region's SFU.
  media_env = { for k, v in {
    LIVE_PROVIDER      = "livekit"
    LIVEKIT_URL        = "wss://${try(var.media.domain, "")}"
    LIVE_EGRESS_OUTPUT = "s3"
  } : k => v if local.media_on }
  media_secrets = [for s in [
    { name = "LIVEKIT_API_KEY", valueFrom = "${try(var.media.keys_secret_arn, "")}:api_key::" },
    { name = "LIVEKIT_API_SECRET", valueFrom = "${try(var.media.keys_secret_arn, "")}:api_secret::" },
  ] : s if local.media_on]
  # Encoded per service, so the two definitions need not share one type.
  container_json = {
    for svc in ["api", "worker"] : svc => jsonencode([{
      name         = svc
      image        = svc == "api" ? var.api_image : var.worker_image
      essential    = true
      stopTimeout  = 45 # SIGTERM, 15 s drain, in-flight requests, close
      environment  = [for k, v in local.common_env : { name = k, value = v }]
      secrets      = concat([for k, arn in var.app_secrets : { name = k, valueFrom = arn }], svc == "api" ? local.media_secrets : [])
      portMappings = [for p in (svc == "api" ? [4000] : []) : { containerPort = p, protocol = "tcp" }]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.app[svc].name
          awslogs-region        = data.aws_region.current.region
          awslogs-stream-prefix = svc
        }
      }
    }])
  }
}

resource "aws_ecs_task_definition" "app" {
  for_each                 = local.deploy_services ? toset(["api", "worker"]) : toset([])
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.key == "api" ? 1024 : 2048
  memory                   = each.key == "api" ? 2048 : 4096
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.app.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  container_definitions = local.container_json[each.key]
  tags                  = local.tags
}

resource "aws_ecs_service" "app" {
  for_each        = aws_ecs_task_definition.app
  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = each.value.arn
  desired_count   = each.key == "api" ? var.api_min_tasks : (local.production ? 2 : 1)
  launch_type     = "FARGATE"

  # Rolling, zero-downtime: new tasks must be healthy before old ones stop, and a
  # deploy that cannot get healthy rolls itself back (ADR 0015 section 6).
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  health_check_grace_period_seconds = each.key == "api" ? 30 : null

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }

  dynamic "load_balancer" {
    for_each = each.key == "api" ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.api.arn
      container_name   = "api"
      container_port   = 4000
    }
  }

  lifecycle {
    ignore_changes = [desired_count] # the autoscaler owns it
  }
  tags = local.tags
}

# One worker per Enterprise dedicated database, taking only that database's data-job
# queue (data-jobs-<key>, ADR 0015 section 2). Same image as the shared worker.
locals {
  dedicated_workers = local.deploy_services ? var.dedicated_worker_database_urls : {}
}

resource "aws_ecs_task_definition" "dedicated_worker" {
  for_each                 = local.dedicated_workers
  family                   = "${local.name}-worker-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 1024
  memory                   = 2048
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.app.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  container_definitions = jsonencode([{
    name        = "worker"
    image       = var.worker_image
    essential   = true
    stopTimeout = 45
    environment = [for k, v in merge(local.common_env, { DATABASE_KEY = each.key }) : { name = k, value = v }]
    secrets = concat(
      [for k, arn in var.app_secrets : { name = k, valueFrom = arn } if k != "DATABASE_URL"],
      [{ name = "DATABASE_URL", valueFrom = each.value }],
    )
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app["worker-${each.key}"].name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "worker"
      }
    }
  }])
  tags = local.tags
}

resource "aws_ecs_service" "dedicated_worker" {
  for_each                           = aws_ecs_task_definition.dedicated_worker
  name                               = "worker-${each.key}"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = each.value.arn
  desired_count                      = 1
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }
  tags = local.tags
}

# The migration task: not a service. The release pipeline runs it once, and waits for
# it to exit 0, before updating the services (docs/runbooks/production-apply.md). It
# migrates the shared regional database, then every dedicated database. The same task,
# with a command override, runs tenant:move and tenant:restore.
resource "aws_ecs_task_definition" "migrate" {
  count                    = var.migrate_image != null ? 1 : 0
  family                   = "${local.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.app.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }
  container_definitions = jsonencode([{
    name        = "migrate"
    image       = var.migrate_image
    essential   = true
    command     = ["sh", "-c", "pnpm --filter @edusaas/db migrate ${var.region_code} latest && pnpm --filter @edusaas/db migrate dedicated latest"]
    environment = [{ name = "APP_ENV", value = var.environment }]
    secrets     = [for k, arn in var.migration_secrets : { name = k, valueFrom = arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app["migrate"].name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "migrate"
      }
    }
  }])
  tags = local.tags
}

resource "aws_appautoscaling_target" "api" {
  count              = local.deploy_services ? 1 : 0
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.app["api"].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.api_min_tasks
  max_capacity       = var.api_max_tasks
}

resource "aws_appautoscaling_policy" "api_cpu" {
  count              = local.deploy_services ? 1 : 0
  name               = "${local.name}-api-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  resource_id        = aws_appautoscaling_target.api[0].resource_id
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  target_tracking_scaling_policy_configuration {
    target_value       = 50
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

# Peak days (results, fee deadlines, payroll; tests/load): scale out before the rush.
resource "aws_appautoscaling_scheduled_action" "peak_start" {
  for_each           = { for w in var.peak_windows : w.name => w if local.deploy_services }
  name               = "${local.name}-${each.key}-start"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  resource_id        = aws_appautoscaling_target.api[0].resource_id
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  schedule           = each.value.start
  scalable_target_action {
    min_capacity = each.value.min_tasks
    max_capacity = var.api_max_tasks
  }
}

resource "aws_appautoscaling_scheduled_action" "peak_end" {
  for_each           = { for w in var.peak_windows : w.name => w if local.deploy_services }
  name               = "${local.name}-${each.key}-end"
  service_namespace  = aws_appautoscaling_target.api[0].service_namespace
  resource_id        = aws_appautoscaling_target.api[0].resource_id
  scalable_dimension = aws_appautoscaling_target.api[0].scalable_dimension
  schedule           = each.value.end
  scalable_target_action {
    min_capacity = var.api_min_tasks
    max_capacity = var.api_max_tasks
  }
}

# --- Alarms (page the on-call rota) -------------------------------------------

locals {
  alarms_on = var.alarm_topic_arn != null
}

resource "aws_cloudwatch_metric_alarm" "api_5xx" {
  count               = local.alarms_on ? 1 : 0
  alarm_name          = "${local.name}-api-5xx"
  alarm_description   = "API 5xx above 50 a minute for 5 minutes. Runbook: docs/runbooks/api-errors.md"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.api.arn_suffix }
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 5
  threshold           = 50
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "api_latency" {
  count               = local.alarms_on ? 1 : 0
  alarm_name          = "${local.name}-api-p95"
  alarm_description   = "API p95 above 1 s for 10 minutes (pages must load in 2 s). Runbook: docs/runbooks/slow-api.md"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "TargetResponseTime"
  dimensions          = { LoadBalancer = aws_lb.api.arn_suffix }
  extended_statistic  = "p95"
  period              = 60
  evaluation_periods  = 10
  threshold           = 1
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "healthy_hosts" {
  count               = local.alarms_on ? 1 : 0
  alarm_name          = "${local.name}-api-unhealthy"
  alarm_description   = "Fewer than 2 healthy API tasks. Runbook: docs/runbooks/api-down.md"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = { LoadBalancer = aws_lb.api.arn_suffix, TargetGroup = aws_lb_target_group.api.arn_suffix }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 3
  threshold           = 2
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  for_each            = { for k, db in aws_db_instance.main : k => db.identifier if local.alarms_on }
  alarm_name          = "${local.name}-${each.key}-db-cpu"
  alarm_description   = "Database CPU above 80% for 15 minutes. Runbook: docs/runbooks/database.md"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = each.value }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

resource "aws_cloudwatch_metric_alarm" "db_storage" {
  for_each            = { for k, db in aws_db_instance.main : k => db.identifier if local.alarms_on }
  alarm_name          = "${local.name}-${each.key}-db-storage"
  alarm_description   = "Under 20 GB free. Runbook: docs/runbooks/database.md"
  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = { DBInstanceIdentifier = each.value }
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 20 * 1024 * 1024 * 1024
  comparison_operator = "LessThanThreshold"
  alarm_actions       = [var.alarm_topic_arn]
}

output "api_load_balancer_dns" {
  value = aws_lb.api.dns_name
}

output "redis_endpoint" {
  value = aws_elasticache_replication_group.main.primary_endpoint_address
}

output "migrate_task" {
  description = "What `aws ecs run-task` needs to run the migration task (docs/runbooks/production-apply.md)"
  value = var.migrate_image == null ? null : {
    cluster         = aws_ecs_cluster.main.name
    task_definition = aws_ecs_task_definition.migrate[0].arn
    subnets         = aws_subnet.private[*].id
    security_group  = aws_security_group.tasks.id
  }
}
