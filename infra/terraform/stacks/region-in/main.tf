terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
  backend "s3" {}
}

# Values per environment live in <environment>.tfvars (see production.tfvars.example).
# The production apply is an operator action: docs/runbooks/production-apply.md.

variable "environment" {
  description = "dev, staging or production"
  type        = string
  default     = "dev"
}

variable "db_instance_class" {
  type    = string
  default = "db.r7g.large"
}

variable "dedicated_databases" {
  type = map(object({
    instance_class       = string
    allocated_storage_gb = number
  }))
  default = {}
}

variable "api_image" {
  type    = string
  default = null
}

variable "worker_image" {
  type    = string
  default = null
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
  type = list(object({
    name      = string
    start     = string
    end       = string
    min_tasks = number
  }))
  default = []
}

variable "certificate_arn" {
  type    = string
  default = null
}

variable "app_secrets" {
  type    = map(string)
  default = {}
}

variable "app_environment" {
  type    = map(string)
  default = {}
}

variable "migrate_image" {
  type    = string
  default = null
}

variable "migration_secrets" {
  type    = map(string)
  default = {}
}

variable "dedicated_worker_database_urls" {
  type    = map(string)
  default = {}
}

variable "media" {
  description = "Live classes (modules/region/media.tf); null leaves them out"
  type        = any
  default     = null
}

variable "alarm_topic_arn" {
  type    = string
  default = null
}

provider "aws" {
  region = "ap-south-1"
}

provider "aws" {
  alias  = "backup"
  region = "ap-south-2"
}

module "region" {
  source = "../../modules/region"
  providers = {
    aws        = aws
    aws.backup = aws.backup
  }
  region_code         = "in"
  environment         = var.environment
  backup_region       = "ap-south-2"
  vpc_cidr            = "10.40.0.0/16"
  db_instance_class   = var.db_instance_class
  dedicated_databases = var.dedicated_databases
  api_image           = var.api_image
  worker_image        = var.worker_image
  api_min_tasks       = var.api_min_tasks
  api_max_tasks       = var.api_max_tasks
  peak_windows        = var.peak_windows
  certificate_arn     = var.certificate_arn
  app_secrets         = var.app_secrets
  app_environment     = var.app_environment
  alarm_topic_arn     = var.alarm_topic_arn

  migrate_image                  = var.migrate_image
  migration_secrets              = var.migration_secrets
  dedicated_worker_database_urls = var.dedicated_worker_database_urls
  media                          = var.media
}

output "database_endpoints" {
  value = module.region.database_endpoints
}

output "api_load_balancer_dns" {
  value = module.region.api_load_balancer_dns
}

output "storage_bucket" {
  value = module.region.storage_bucket
}

output "migrate_task" {
  value = module.region.migrate_task
}

output "sfu" {
  value = module.region.sfu
}
