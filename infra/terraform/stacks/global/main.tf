terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.4"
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

variable "base_domain" {
  type    = string
  default = null
}

variable "images" {
  type    = map(string)
  default = {}
}

variable "api_certificate_arn" {
  type    = string
  default = null
}

variable "cdn_certificate_arn" {
  type    = string
  default = null
}

variable "app_secrets" {
  type    = map(map(string))
  default = {}
}

variable "app_environment" {
  type    = map(map(string))
  default = {}
}

variable "alarm_topic_arn" {
  type    = string
  default = null
}

variable "inbound_email" {
  description = <<-EOT
    Support inbound email (ADR 0006, ADR 0015); null leaves it off. Build the Lambda
    first: pnpm --filter @edusaas/inbound-email build.
    region: one where SES receives mail (where mail is processed: counsel, go-live L7);
    domain: support.<base domain>; endpoint_url: https://<control plane>/v1/support-hooks/email;
    secret_arn: SUPPORT_INBOUND_SECRET in Secrets Manager; alarm_topic_arn: an SNS topic
    in that same region.
  EOT
  type = object({
    region          = string
    domain          = string
    endpoint_url    = string
    secret_arn      = string
    alarm_topic_arn = optional(string)
  })
  default = null
}

variable "release" {
  description = <<-EOT
    The registry and the release workflow's role (.github/workflows/release.yml).
    github_repository: owner/name; replica_regions: where images are copied for a
    region loss (go-live R8). null leaves the registry out (dev).
  EOT
  type = object({
    github_repository = string
    replica_regions   = list(string)
  })
  default = null
}

provider "aws" {
  region = "ap-south-1"
}

provider "aws" {
  alias  = "inbound"
  region = var.inbound_email == null ? "ap-south-1" : var.inbound_email.region
}

provider "aws" {
  alias  = "backup"
  region = "ap-south-2"
}

# CloudFront's certificate and WAF live in us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
}

module "control_plane" {
  source = "../../modules/control-plane"
  providers = {
    aws           = aws
    aws.backup    = aws.backup
    aws.us_east_1 = aws.us_east_1
  }
  environment         = var.environment
  backup_region       = "ap-south-2"
  base_domain         = var.base_domain
  images              = var.images
  api_certificate_arn = var.api_certificate_arn
  cdn_certificate_arn = var.cdn_certificate_arn
  app_secrets         = var.app_secrets
  app_environment     = var.app_environment
  alarm_topic_arn     = var.alarm_topic_arn
}

module "release" {
  source            = "../../modules/release"
  count             = var.release == null ? 0 : 1
  name              = "edusaas-${var.environment}"
  replica_regions   = var.release.replica_regions
  github_repository = var.release.github_repository
  site_buckets      = module.control_plane.site_buckets
  distribution_arns = [for d in values(module.control_plane.cdn_distributions) : d.arn]
}

data "archive_file" "inbound_email" {
  count       = var.inbound_email == null ? 0 : 1
  type        = "zip"
  source_file = "${path.module}/../../../../packages/inbound-email/dist/lambda/handler.mjs"
  output_path = "${path.module}/.build/inbound-email.zip"
}

module "inbound_email" {
  source          = "../../modules/inbound-email"
  count           = var.inbound_email == null ? 0 : 1
  providers       = { aws = aws.inbound }
  name            = "edusaas-${var.environment}-inbound"
  domain          = var.inbound_email.domain
  endpoint_url    = var.inbound_email.endpoint_url
  secret_arn      = var.inbound_email.secret_arn
  lambda_zip      = data.archive_file.inbound_email[0].output_path
  alarm_topic_arn = var.inbound_email.alarm_topic_arn
}

output "database_endpoint" {
  value = module.control_plane.database_endpoint
}

output "cdn_domains" {
  value = module.control_plane.cdn_domains
}

output "inbound_email_dns" {
  value = var.inbound_email == null ? null : module.inbound_email[0].dns_records
}

output "image_repositories" {
  value = var.release == null ? null : module.release[0].repositories
}

output "release_role_arn" {
  description = "Set as the AWS_RELEASE_ROLE_ARN variable of the repository's production environment"
  value       = var.release == null ? null : module.release[0].release_role_arn
}

output "site_buckets" {
  value = module.control_plane.site_buckets
}

output "cdn_distribution_ids" {
  value = { for k, d in module.control_plane.cdn_distributions : k => d.id }
}
