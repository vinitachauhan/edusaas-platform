# Release plumbing (ADR 0015 sections 9 and 13): the container registry, its copies in
# the other regions, and the role the release workflow (.github/workflows/release.yml)
# assumes through GitHub's OIDC provider. No long-lived AWS keys exist anywhere.
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.0"
    }
  }
}

variable "name" {
  description = "Name prefix, e.g. edusaas-production"
  type        = string
}

variable "repositories" {
  description = "One ECR repository per image the release builds"
  type        = list(string)
  default     = ["api", "worker", "auth-edge", "control-plane", "migrate", "media-worker"]
}

variable "replica_regions" {
  description = "Regions every pushed image is copied to, so a region can be rebuilt without the primary (go-live R8)"
  type        = list(string)
  default     = []
}

variable "github_repository" {
  description = "owner/name of the repository whose release workflow may push; null creates no role"
  type        = string
  default     = null
}

variable "release_environment" {
  description = "The GitHub environment the release job runs in (protected by required reviewers)"
  type        = string
  default     = "production"
}

variable "site_buckets" {
  description = "Static site buckets the release uploads to (web, admin), by key"
  type        = map(string)
  default     = {}
}

variable "distribution_arns" {
  description = "CloudFront distributions the release invalidates after an upload"
  type        = list(string)
  default     = []
}

data "aws_caller_identity" "current" {}

resource "aws_ecr_repository" "image" {
  for_each = toset(var.repositories)
  name     = "edusaas-${each.key}"
  # A tag never moves: Terraform deploys by digest, and a pushed digest is what was signed.
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration {
    scan_on_push = true
  }
  encryption_configuration {
    encryption_type = "AES256"
  }
}

resource "aws_ecr_lifecycle_policy" "image" {
  for_each   = aws_ecr_repository.image
  repository = each.value.name
  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Untagged leftovers of interrupted pushes"
        selection    = { tagStatus = "untagged", countType = "sinceImagePushed", countUnit = "days", countNumber = 14 }
        action       = { type = "expire" }
      },
      {
        # Enough to roll back across months of releases; signatures are tagged images too.
        rulePriority = 2
        description  = "Keep the newest 300 images"
        selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 300 }
        action       = { type = "expire" }
      },
    ]
  })
}

resource "aws_ecr_replication_configuration" "copies" {
  count = length(var.replica_regions) > 0 ? 1 : 0
  replication_configuration {
    rule {
      dynamic "destination" {
        for_each = var.replica_regions
        content {
          region      = destination.value
          registry_id = data.aws_caller_identity.current.account_id
        }
      }
      repository_filter {
        filter      = "edusaas-"
        filter_type = "PREFIX_MATCH"
      }
    }
  }
}

# --- The release workflow's role ---------------------------------------------------

resource "aws_iam_openid_connect_provider" "github" {
  count          = var.github_repository == null ? 0 : 1
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

data "aws_iam_policy_document" "release_trust" {
  count = var.github_repository == null ? 0 : 1
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github[0].arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only jobs in the protected environment: a branch or a fork cannot push images.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:${var.release_environment}"]
    }
  }
}

resource "aws_iam_role" "release" {
  count              = var.github_repository == null ? 0 : 1
  name               = "${var.name}-release"
  assume_role_policy = data.aws_iam_policy_document.release_trust[0].json
}

data "aws_iam_policy_document" "release" {
  count = var.github_repository == null ? 0 : 1
  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    actions = [
      "ecr:BatchCheckLayerAvailability",
      "ecr:BatchGetImage",
      "ecr:CompleteLayerUpload",
      "ecr:DescribeImages",
      "ecr:GetDownloadUrlForLayer",
      "ecr:InitiateLayerUpload",
      "ecr:PutImage",
      "ecr:UploadLayerPart",
    ]
    resources = [for r in aws_ecr_repository.image : r.arn]
  }
  dynamic "statement" {
    for_each = length(var.site_buckets) > 0 ? [1] : []
    content {
      actions   = ["s3:ListBucket"]
      resources = [for b in values(var.site_buckets) : "arn:aws:s3:::${b}"]
    }
  }
  dynamic "statement" {
    for_each = length(var.site_buckets) > 0 ? [1] : []
    content {
      actions   = ["s3:PutObject", "s3:DeleteObject", "s3:GetObject"]
      resources = [for b in values(var.site_buckets) : "arn:aws:s3:::${b}/*"]
    }
  }
  dynamic "statement" {
    for_each = length(var.distribution_arns) > 0 ? [1] : []
    content {
      actions   = ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"]
      resources = var.distribution_arns
    }
  }
}

resource "aws_iam_role_policy" "release" {
  count  = var.github_repository == null ? 0 : 1
  role   = aws_iam_role.release[0].id
  policy = data.aws_iam_policy_document.release[0].json
}

output "repositories" {
  value = { for k, r in aws_ecr_repository.image : k => r.repository_url }
}

output "release_role_arn" {
  value = var.github_repository == null ? null : aws_iam_role.release[0].arn
}
