# Object storage: documents, exports, media. Private, encrypted with the region's
# key, versioned (AWS Backup needs it; a deleted object can be restored for 30 days).

resource "aws_s3_bucket" "storage" {
  bucket = "${local.name}-storage"
  tags   = local.tags
}

resource "aws_s3_bucket_public_access_block" "storage" {
  bucket                  = aws_s3_bucket.storage.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "storage" {
  bucket = aws_s3_bucket.storage.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "storage" {
  bucket = aws_s3_bucket.storage.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.data.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "storage" {
  bucket = aws_s3_bucket.storage.id
  versioning_configuration {
    status = "Enabled"
  }
}

# Live-class media (ADR 0012 §7): encoded tracks move to infrequent access (still
# instant) after 14 days. Deletion at 90 or 180 days is not a lifecycle rule: the API's
# live clock does it, after warning the tenant. S3 allows one lifecycle configuration
# per bucket, so every rule for this bucket is here.
resource "aws_s3_bucket_lifecycle_configuration" "storage" {
  bucket     = aws_s3_bucket.storage.id
  depends_on = [aws_s3_bucket_versioning.storage]

  rule {
    id     = "live-media-infrequent-access"
    status = "Enabled"
    filter {
      prefix = "media/"
    }
    transition {
      days          = 14
      storage_class = "STANDARD_IA"
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {
      prefix = ""
    }
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }

  rule {
    id     = "old-versions-30-days"
    status = "Enabled"
    filter {
      prefix = ""
    }
    noncurrent_version_expiration {
      noncurrent_days = 30
    }
  }
}

output "storage_bucket" {
  value = aws_s3_bucket.storage.bucket
}
