# Global control plane (plan D5; ADR 0015 section 9). Holds no student or academic
# data: tenant directory, billing, Admin console, auth edge, platform audit.
#   - PostgreSQL 18 (Multi-AZ, PITR 14 days, daily backups kept 30 days, copied to
#     the backup region)
#   - ECS Fargate: auth edge and control-plane API behind one ALB (host routing), AWS WAF
#   - The web app and Admin console: static builds on S3 behind CloudFront, with a
#     CloudFront-scope WAF (which AWS keeps in us-east-1)
#
# CI runs fmt and validate only; the production apply is an operator action.

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = ">= 6.0"
      configuration_aliases = [aws.backup, aws.us_east_1]
    }
  }
}

variable "environment" {
  description = "dev, staging or production"
  type        = string
}

variable "backup_region" {
  type    = string
  default = "ap-south-2"
}

variable "vpc_cidr" {
  type    = string
  default = "10.30.0.0/16"
}

variable "db_instance_class" {
  type    = string
  default = "db.r7g.large"
}

variable "base_domain" {
  description = "The product's domain; tenants live at <subdomain>.<base_domain>"
  type        = string
  default     = null
}

variable "images" {
  description = "Container images by service: auth-edge, control-plane"
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for i in values(var.images) : can(regex("@sha256:[0-9a-f]{64}$", i))])
    error_message = "Pin images by digest (...@sha256:<64 hex>), the digest the release signed: a tag can be pointed at an unsigned image."
  }
}

variable "api_certificate_arn" {
  description = "ACM certificate (this region) for edge.<base> and control.<base>"
  type        = string
  default     = null
}

variable "cdn_certificate_arn" {
  description = "ACM certificate in us-east-1 for app.<base>, *.<base> and admin.<base>"
  type        = string
  default     = null
}

variable "app_secrets" {
  description = "Secrets Manager ARNs by service, then by environment variable"
  type        = map(map(string))
  default     = {}
}

variable "app_environment" {
  type    = map(map(string))
  default = {}
}

variable "alarm_topic_arn" {
  type    = string
  default = null
}

locals {
  name       = "edusaas-${var.environment}-global"
  production = var.environment == "production"
  tags = {
    Project     = "edusaas"
    Environment = var.environment
    DataPlane   = "global"
  }
  services = {
    auth-edge     = { port = 4100, host = "edge" }
    control-plane = { port = 4300, host = "control" }
  }
  deploy = var.api_certificate_arn != null && length(var.images) == length(local.services) && var.base_domain != null
}

output "name_prefix" {
  value = local.name
}

# --- Network ------------------------------------------------------------------

data "aws_availability_zones" "available" {
  state = "available"
}

data "aws_region" "current" {}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = local.name })
}

resource "aws_subnet" "public" {
  count             = 3
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index)
  availability_zone = data.aws_availability_zones.available.names[count.index]
  tags              = merge(local.tags, { Name = "${local.name}-public-${count.index}" })
}

resource "aws_subnet" "private" {
  count             = 3
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 1)
  availability_zone = data.aws_availability_zones.available.names[count.index]
  tags              = merge(local.tags, { Name = "${local.name}-private-${count.index}" })
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = local.tags
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
  tags = local.tags
}

resource "aws_route_table_association" "public" {
  count          = 3
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = local.tags
}

resource "aws_nat_gateway" "main" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags          = local.tags
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.main.id
  }
  tags = local.tags
}

resource "aws_route_table_association" "private" {
  count          = 3
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

resource "aws_security_group" "alb" {
  name   = "${local.name}-alb"
  vpc_id = aws_vpc.main.id
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = [var.vpc_cidr]
  }
  tags = local.tags
}

resource "aws_security_group" "tasks" {
  name   = "${local.name}-tasks"
  vpc_id = aws_vpc.main.id
  ingress {
    from_port       = 4000
    to_port         = 4400
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_security_group" "db" {
  name   = "${local.name}-db"
  vpc_id = aws_vpc.main.id
  ingress {
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.tasks.id]
  }
  tags = local.tags
}

# --- Database and backups -------------------------------------------------------

resource "aws_kms_key" "data" {
  description         = "${local.name} data at rest"
  enable_key_rotation = true
  tags                = local.tags
}

resource "aws_kms_key" "backup" {
  provider            = aws.backup
  description         = "${local.name} backups"
  enable_key_rotation = true
  tags                = local.tags
}

resource "aws_db_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_instance" "main" {
  identifier                          = local.name
  engine                              = "postgres"
  engine_version                      = "18"
  instance_class                      = var.db_instance_class
  db_name                             = "edusaas_global"
  allocated_storage                   = 100
  max_allocated_storage               = 400
  storage_type                        = "gp3"
  storage_encrypted                   = true
  kms_key_id                          = aws_kms_key.data.arn
  username                            = "edusaas_owner"
  manage_master_user_password         = true
  iam_database_authentication_enabled = true
  db_subnet_group_name                = aws_db_subnet_group.main.name
  vpc_security_group_ids              = [aws_security_group.db.id]
  publicly_accessible                 = false
  multi_az                            = local.production
  backup_retention_period             = local.production ? 14 : 3
  copy_tags_to_snapshot               = true
  deletion_protection                 = local.production
  skip_final_snapshot                 = !local.production
  final_snapshot_identifier           = local.production ? "${local.name}-final" : null
  performance_insights_enabled        = true
  performance_insights_kms_key_id     = aws_kms_key.data.arn
  tags                                = local.tags
}

resource "aws_db_instance_automated_backups_replication" "main" {
  count                  = local.production ? 1 : 0
  provider               = aws.backup
  source_db_instance_arn = aws_db_instance.main.arn
  kms_key_id             = aws_kms_key.backup.arn
  retention_period       = 14
}

resource "aws_backup_vault" "main" {
  name        = local.name
  kms_key_arn = aws_kms_key.data.arn
}

resource "aws_backup_vault" "copy" {
  provider    = aws.backup
  name        = "${local.name}-copy"
  kms_key_arn = aws_kms_key.backup.arn
}

resource "aws_backup_plan" "daily" {
  name = "${local.name}-daily"
  rule {
    rule_name         = "daily-30-days"
    target_vault_name = aws_backup_vault.main.name
    schedule          = "cron(30 21 * * ? *)"
    lifecycle {
      delete_after = 30
    }
    copy_action {
      destination_vault_arn = aws_backup_vault.copy.arn
      lifecycle {
        delete_after = 30
      }
    }
  }
}

data "aws_iam_policy_document" "backup_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["backup.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "backup" {
  name               = "${local.name}-backup"
  assume_role_policy = data.aws_iam_policy_document.backup_assume.json
}

resource "aws_iam_role_policy_attachment" "backup" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_backup_selection" "db" {
  name         = "${local.name}-db"
  plan_id      = aws_backup_plan.daily.id
  iam_role_arn = aws_iam_role.backup.arn
  resources    = [aws_db_instance.main.arn]
}

# --- Services: auth edge and control plane ---------------------------------------

resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enhanced"
  }
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "svc" {
  for_each          = local.services
  name              = "/edusaas/${var.environment}/global/${each.key}"
  retention_in_days = 90
}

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
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

data "aws_iam_policy_document" "execution_secrets" {
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = length(flatten([for m in values(var.app_secrets) : values(m)])) > 0 ? flatten([for m in values(var.app_secrets) : values(m)]) : ["arn:aws:secretsmanager:*:*:secret:none"]
  }
}

resource "aws_iam_role_policy" "execution_secrets" {
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution_secrets.json
}

resource "aws_lb" "main" {
  name                       = "${local.name}-api"
  load_balancer_type         = "application"
  subnets                    = aws_subnet.public[*].id
  security_groups            = [aws_security_group.alb.id]
  drop_invalid_header_fields = true
  enable_deletion_protection = local.production
  tags                       = local.tags
}

resource "aws_lb_target_group" "svc" {
  for_each             = local.services
  name                 = substr("${local.name}-${each.key}", 0, 32)
  port                 = each.value.port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = aws_vpc.main.id
  deregistration_delay = 30
  health_check {
    path                = "/health"
    interval            = 10
    healthy_threshold   = 2
    unhealthy_threshold = 2
  }
}

resource "aws_lb_listener" "https" {
  count             = local.deploy ? 1 : 0
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.api_certificate_arn
  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      status_code  = "404"
    }
  }
}

resource "aws_lb_listener_rule" "svc" {
  for_each     = { for k, v in local.services : k => v if local.deploy }
  listener_arn = aws_lb_listener.https[0].arn
  priority     = each.value.port
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.svc[each.key].arn
  }
  condition {
    host_header {
      values = ["${each.value.host}.${var.base_domain}"]
    }
  }
}

resource "aws_ecs_task_definition" "svc" {
  for_each                 = { for k, v in local.services : k => v if local.deploy }
  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  container_definitions = jsonencode([{
    name         = each.key
    image        = var.images[each.key]
    essential    = true
    stopTimeout  = 45
    portMappings = [{ containerPort = each.value.port, protocol = "tcp" }]
    environment  = [for k, v in merge(lookup(var.app_environment, each.key, {}), { APP_ENV = var.environment, COOKIE_SECURE = "true" }) : { name = k, value = v }]
    secrets      = [for k, arn in lookup(var.app_secrets, each.key, {}) : { name = k, valueFrom = arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.svc[each.key].name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = each.key
      }
    }
  }])
}

resource "aws_ecs_service" "svc" {
  for_each                           = aws_ecs_task_definition.svc
  name                               = each.key
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = each.value.arn
  desired_count                      = local.production ? 2 : 1
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = 30
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.tasks.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.svc[each.key].arn
    container_name   = each.key
    container_port   = local.services[each.key].port
  }
}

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
        }
      }
      visibility_config {
        cloudwatch_metrics_enabled = true
        metric_name                = rule.key
        sampled_requests_enabled   = true
      }
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-api"
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "api" {
  resource_arn = aws_lb.main.arn
  web_acl_arn  = aws_wafv2_web_acl.api.arn
}

# --- Web app and Admin console (static, CloudFront) ------------------------------

resource "aws_s3_bucket" "site" {
  for_each = toset(["web", "admin"])
  bucket   = "${local.name}-${each.key}"
  tags     = local.tags
}

resource "aws_s3_bucket_public_access_block" "site" {
  for_each                = aws_s3_bucket.site
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_cloudfront_origin_access_control" "site" {
  name                              = local.name
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_wafv2_web_acl" "cdn" {
  provider = aws.us_east_1
  name     = "${local.name}-cdn"
  scope    = "CLOUDFRONT"
  default_action {
    allow {}
  }
  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 10
    override_action {
      none {}
    }
    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesCommonRuleSet"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "common"
      sampled_requests_enabled   = true
    }
  }
  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.name}-cdn"
    sampled_requests_enabled   = true
  }
}

# Headers of the two static sites; the local server (@edusaas/static-site, headers.ts)
# sends the same. Scripts are restricted per page by a hashed <meta> policy written at
# build time (eds-site-csp, docs/security/findings.md F-03); a <meta> cannot express
# frame-ancestors, so that part stays here.
resource "aws_cloudfront_response_headers_policy" "site" {
  for_each = toset(["web", "admin"])
  name     = "${local.name}-${each.key}-headers"
  security_headers_config {
    strict_transport_security {
      access_control_max_age_sec = 63072000
      include_subdomains         = true
      preload                    = true
      override                   = true
    }
    content_type_options {
      override = true
    }
    frame_options {
      frame_option = "DENY"
      override     = true
    }
    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }
    content_security_policy {
      content_security_policy = "frame-ancestors 'none'; object-src 'none'; base-uri 'self'"
      override                = true
    }
  }
  dynamic "custom_headers_config" {
    for_each = each.key == "admin" ? [1] : []
    content {
      # The staff console is never indexed by search engines.
      items {
        header   = "X-Robots-Tag"
        value    = "noindex, nofollow"
        override = true
      }
    }
  }
}

# Next.js exports /fees as fees.html; this maps clean addresses to those files. The
# local server runs the very same file.
resource "aws_cloudfront_function" "site_rewrite" {
  name    = "${local.name}-site-rewrite"
  runtime = "cloudfront-js-2.0"
  publish = true
  code    = file("${path.module}/../../../../packages/static-site/cloudfront/site-rewrite.js")
}

resource "aws_cloudfront_distribution" "site" {
  for_each            = { for k, b in aws_s3_bucket.site : k => b if var.cdn_certificate_arn != null && var.base_domain != null }
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  aliases             = each.key == "admin" ? ["admin.${var.base_domain}"] : ["app.${var.base_domain}", "*.${var.base_domain}"]
  web_acl_id          = aws_wafv2_web_acl.cdn.arn
  price_class         = "PriceClass_All"

  origin {
    origin_id                = "s3"
    domain_name              = each.value.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id           = "s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = "658327ea-f89d-4fab-a63d-7e88639e58f6" # Managed-CachingOptimized
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site[each.key].id
    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.site_rewrite.arn
    }
  }

  # The service worker is checked on every visit, so a release reaches installed apps.
  ordered_cache_behavior {
    path_pattern               = "/sw.js"
    target_origin_id           = "s3"
    viewer_protocol_policy     = "redirect-to-https"
    allowed_methods            = ["GET", "HEAD"]
    cached_methods             = ["GET", "HEAD"]
    compress                   = true
    cache_policy_id            = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # Managed-CachingDisabled
    response_headers_policy_id = aws_cloudfront_response_headers_policy.site[each.key].id
  }

  # S3 answers 403 for a missing key (the bucket is private): show the site's 404 page.
  custom_error_response {
    error_code            = 403
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 60
  }
  custom_error_response {
    error_code            = 404
    response_code         = 404
    response_page_path    = "/404.html"
    error_caching_min_ttl = 60
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.cdn_certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }
  tags = local.tags
}

data "aws_iam_policy_document" "site" {
  for_each = aws_cloudfront_distribution.site
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.site[each.key].arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [each.value.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "site" {
  for_each = data.aws_iam_policy_document.site
  bucket   = aws_s3_bucket.site[each.key].id
  policy   = each.value.json
}

resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  count               = var.alarm_topic_arn == null ? 0 : 1
  alarm_name          = "${local.name}-db-cpu"
  alarm_description   = "Control-plane database CPU above 80% for 15 minutes. Runbook: docs/runbooks/database.md"
  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = { DBInstanceIdentifier = aws_db_instance.main.identifier }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  threshold           = 80
  comparison_operator = "GreaterThanThreshold"
  alarm_actions       = [var.alarm_topic_arn]
}

output "database_endpoint" {
  value = aws_db_instance.main.address
}

output "api_load_balancer_dns" {
  value = aws_lb.main.dns_name
}

output "cdn_domains" {
  value = { for k, d in aws_cloudfront_distribution.site : k => d.domain_name }
}

output "site_buckets" {
  description = "Static site buckets (web, admin): the release uploads the exported apps here"
  value       = { for k, b in aws_s3_bucket.site : k => b.bucket }
}

output "cdn_distributions" {
  description = "CloudFront distribution ids and ARNs of the static sites, by site"
  value       = { for k, d in aws_cloudfront_distribution.site : k => { id = d.id, arn = d.arn } }
}
