# The public status page (ADR 0015 section 10). Deliberately apart from the product:
# its own state, its own region (us-east-1), no dependency on our VPCs, databases or
# CloudFront distributions, so it stays up when they do not. The page is static
# (status/ at the repo root); the on-call engineer publishes it with
# `pnpm status:build` and an `aws s3 sync` (docs/runbooks/status-page.md).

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

variable "domain" {
  description = "status.<base domain>"
  type        = string
  default     = null
}

variable "certificate_arn" {
  description = "ACM certificate in us-east-1 for the status domain"
  type        = string
  default     = null
}

provider "aws" {
  region = "us-east-1"
}

resource "aws_s3_bucket" "status" {
  bucket_prefix = "edusaas-status-"
}

resource "aws_s3_bucket_public_access_block" "status" {
  bucket                  = aws_s3_bucket.status.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "status" {
  bucket = aws_s3_bucket.status.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_cloudfront_origin_access_control" "status" {
  name                              = "edusaas-status"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "status" {
  enabled             = true
  is_ipv6_enabled     = true
  default_root_object = "index.html"
  aliases             = var.domain == null ? [] : [var.domain]
  price_class         = "PriceClass_All"

  origin {
    origin_id                = "s3"
    domain_name              = aws_s3_bucket.status.bucket_regional_domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.status.id
  }

  default_cache_behavior {
    target_origin_id       = "s3"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    compress               = true
    # Short: an update must reach readers within a minute.
    min_ttl     = 0
    default_ttl = 30
    max_ttl     = 60
    forwarded_values {
      query_string = false
      cookies {
        forward = "none"
      }
    }
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = var.certificate_arn == null
    acm_certificate_arn            = var.certificate_arn
    ssl_support_method             = var.certificate_arn == null ? null : "sni-only"
    minimum_protocol_version       = var.certificate_arn == null ? null : "TLSv1.2_2021"
  }
}

data "aws_iam_policy_document" "status" {
  statement {
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.status.arn}/*"]
    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.status.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "status" {
  bucket = aws_s3_bucket.status.id
  policy = data.aws_iam_policy_document.status.json
}

output "bucket" {
  value = aws_s3_bucket.status.bucket
}

output "distribution_id" {
  value = aws_cloudfront_distribution.status.id
}

output "domain_name" {
  value = aws_cloudfront_distribution.status.domain_name
}
