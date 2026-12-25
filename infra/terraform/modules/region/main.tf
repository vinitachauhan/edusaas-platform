# Regional data plane (plan §1, D7, D11; ADR 0015 section 9): VPC, RDS PostgreSQL 18
# (Multi-AZ, PITR, cross-region backups), Enterprise dedicated databases, Redis, S3,
# ECS Fargate (api, worker) behind an ALB with AWS WAF, alarms to the on-call rota.
#
# CI runs fmt and validate only. The production apply is an operator action
# (docs/runbooks/production-apply.md), never run by CI or an assistant.

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source                = "hashicorp/aws"
      version               = ">= 6.0"
      configuration_aliases = [aws.backup]
    }
  }
}

variable "region_code" {
  description = "Data-plane code: in or us"
  type        = string
  validation {
    condition     = contains(["in", "us"], var.region_code)
    error_message = "region_code must be \"in\" or \"us\"."
  }
}

variable "environment" {
  description = "dev, staging or production"
  type        = string
  validation {
    condition     = contains(["dev", "staging", "production"], var.environment)
    error_message = "environment must be dev, staging or production."
  }
}

variable "backup_region" {
  description = "AWS region for cross-region backups (India: ap-south-2 Hyderabad; US: us-east-2)"
  type        = string
}

variable "vpc_cidr" {
  description = "The region's VPC range"
  type        = string
  default     = "10.40.0.0/16"
}

variable "db_instance_class" {
  description = "Shared regional database instance class"
  type        = string
  default     = "db.r7g.large"
}

variable "db_allocated_storage_gb" {
  type    = number
  default = 200
}

variable "dedicated_databases" {
  description = "Enterprise dedicated databases (ADR 0015 section 2), by key (the DEDICATED_DATABASES key)"
  type = map(object({
    instance_class       = string
    allocated_storage_gb = number
  }))
  default = {}
  validation {
    condition     = alltrue([for k in keys(var.dedicated_databases) : can(regex("^[a-z][a-z0-9_]{1,30}$", k))])
    error_message = "Dedicated database keys are lowercase letters, digits and underscores."
  }
}

variable "redis_node_type" {
  type    = string
  default = "cache.r7g.large"
}

variable "api_image" {
  description = "API container image (ECR URI with an immutable tag or digest)"
  type        = string
  default     = null
  validation {
    condition     = var.api_image == null ? true : can(regex("@sha256:[0-9a-f]{64}$", var.api_image))
    error_message = "Pin images by digest (...@sha256:<64 hex>), the digest the release signed: a tag can be pointed at an unsigned image."
  }
}

variable "worker_image" {
  description = "Worker container image"
  type        = string
  default     = null
  validation {
    condition     = var.worker_image == null ? true : can(regex("@sha256:[0-9a-f]{64}$", var.worker_image))
    error_message = "Pin images by digest (...@sha256:<64 hex>), the digest the release signed: a tag can be pointed at an unsigned image."
  }
}

variable "api_min_tasks" {
  type    = number
  default = 3
}

variable "api_max_tasks" {
  type    = number
  default = 30
}

variable "peak_windows" {
  description = "Peak events (results, fee deadlines, payroll): the API keeps at least min_tasks between start and end (UTC, at() expressions)"
  type = list(object({
    name      = string
    start     = string
    end       = string
    min_tasks = number
  }))
  default = []
}

variable "certificate_arn" {
  description = "ACM certificate for the API host (api-<region>.<base domain>) in this region"
  type        = string
  default     = null
}

variable "app_secrets" {
  description = "Secrets Manager ARNs injected into the API and worker, by environment variable name"
  type        = map(string)
  default     = {}
}

variable "app_environment" {
  description = "Plain environment variables for the API and worker (no secrets)"
  type        = map(string)
  default     = {}
}

variable "migrate_image" {
  description = "Migration image (infra/docker/node-service.Dockerfile, target migrate); its task runs before each deploy"
  type        = string
  default     = null
  validation {
    condition     = var.migrate_image == null ? true : can(regex("@sha256:[0-9a-f]{64}$", var.migrate_image))
    error_message = "Pin images by digest (...@sha256:<64 hex>), the digest the release signed: a tag can be pointed at an unsigned image."
  }
}

variable "migration_secrets" {
  description = "Secrets Manager ARNs for the migration task, by variable: <IN|US>_DATABASE_OWNER_URL, DATABASE_OWNER_URL, DEDICATED_DATABASE_OWNER_URLS"
  type        = map(string)
  default     = {}
}

variable "dedicated_worker_database_urls" {
  description = "Per dedicated database key, the Secrets Manager ARN of its app-role URL: each gets a worker for its own data-job queue"
  type        = map(string)
  default     = {}
  validation {
    condition     = alltrue([for k in keys(var.dedicated_worker_database_urls) : contains(keys(var.dedicated_databases), k)])
    error_message = "Every dedicated worker must name a key in dedicated_databases."
  }
}

variable "alarm_topic_arn" {
  description = "SNS topic that pages the on-call rota (docs/operations/on-call.md)"
  type        = string
  default     = null
}

locals {
  name       = "edusaas-${var.environment}-${var.region_code}"
  production = var.environment == "production"
  tags = {
    Project     = "edusaas"
    Environment = var.environment
    DataPlane   = var.region_code
  }
  deploy_services = var.api_image != null && var.worker_image != null && var.certificate_arn != null
}

output "name_prefix" {
  value = local.name
}

output "tags" {
  value = local.tags
}
