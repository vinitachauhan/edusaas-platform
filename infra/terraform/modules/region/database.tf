# PostgreSQL 18 (ADR 0015 section 4): Multi-AZ in production, encrypted with the
# region's key, point-in-time recovery for 14 days (RDS uploads WAL every 5 minutes,
# so the RPO is about 5 minutes against the 15 required), automated backups
# replicated to the backup region,
# and daily AWS Backup snapshots kept 30 days in both regions.

resource "aws_kms_key" "data" {
  description             = "${local.name} data at rest (RDS, Redis, S3, backups)"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_kms_alias" "data" {
  name          = "alias/${local.name}-data"
  target_key_id = aws_kms_key.data.key_id
}

resource "aws_kms_key" "backup" {
  provider                = aws.backup
  description             = "${local.name} backups in ${var.backup_region}"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  tags                    = local.tags
}

resource "aws_db_subnet_group" "main" {
  name       = local.name
  subnet_ids = aws_subnet.private[*].id
  tags       = local.tags
}

resource "aws_db_parameter_group" "pg18" {
  name   = "${local.name}-pg18"
  family = "postgres18"
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
  parameter {
    name  = "log_min_duration_statement"
    value = "1000"
  }
  parameter {
    name         = "shared_preload_libraries"
    value        = "pg_stat_statements"
    apply_method = "pending-reboot"
  }
  # A request that forgets to finish cannot hold locks a migration waits on.
  parameter {
    name  = "idle_in_transaction_session_timeout"
    value = "60000"
  }
  tags = local.tags
}

locals {
  databases = merge(
    { shared = { instance_class = var.db_instance_class, allocated_storage_gb = var.db_allocated_storage_gb } },
    { for k, v in var.dedicated_databases : "dedicated-${replace(k, "_", "-")}" => v },
  )
}

resource "aws_db_instance" "main" {
  for_each = local.databases

  identifier     = "${local.name}-${each.key}"
  engine         = "postgres"
  engine_version = "18"
  instance_class = each.value.instance_class
  db_name        = each.key == "shared" ? "edusaas_${var.region_code}" : "edusaas"

  allocated_storage     = each.value.allocated_storage_gb
  max_allocated_storage = each.value.allocated_storage_gb * 4
  storage_type          = "gp3"
  storage_encrypted     = true
  kms_key_id            = aws_kms_key.data.arn

  username                            = "edusaas_owner"
  manage_master_user_password         = true
  iam_database_authentication_enabled = true

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.data.id]
  parameter_group_name   = aws_db_parameter_group.pg18.name
  publicly_accessible    = false
  multi_az               = local.production

  backup_retention_period   = local.production ? 14 : 3
  backup_window             = "20:00-21:00"
  maintenance_window        = "sun:21:30-sun:23:00"
  copy_tags_to_snapshot     = true
  deletion_protection       = local.production
  skip_final_snapshot       = !local.production
  final_snapshot_identifier = local.production ? "${local.name}-${each.key}-final" : null

  auto_minor_version_upgrade            = true
  performance_insights_enabled          = true
  performance_insights_kms_key_id       = aws_kms_key.data.arn
  performance_insights_retention_period = 7
  enabled_cloudwatch_logs_exports       = ["postgresql"]

  tags = merge(local.tags, { Database = each.key })
}

# Point-in-time restore is possible in the backup region too (regional disaster).
resource "aws_db_instance_automated_backups_replication" "main" {
  for_each               = { for k, db in aws_db_instance.main : k => db.arn if local.production }
  provider               = aws.backup
  source_db_instance_arn = each.value
  kms_key_id             = aws_kms_key.backup.arn
  retention_period       = 14
}

resource "aws_backup_vault" "main" {
  name        = local.name
  kms_key_arn = aws_kms_key.data.arn
  tags        = local.tags
}

resource "aws_backup_vault" "copy" {
  provider    = aws.backup
  name        = "${local.name}-copy"
  kms_key_arn = aws_kms_key.backup.arn
  tags        = local.tags
}

resource "aws_backup_plan" "daily" {
  name = "${local.name}-daily"
  rule {
    rule_name         = "daily-30-days"
    target_vault_name = aws_backup_vault.main.name
    schedule          = "cron(30 21 * * ? *)"
    start_window      = 60
    completion_window = 360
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
  tags = local.tags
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
  tags               = local.tags
}

resource "aws_iam_role_policy_attachment" "backup" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup"
}

resource "aws_iam_role_policy_attachment" "backup_s3" {
  role       = aws_iam_role.backup.name
  policy_arn = "arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Backup"
}

resource "aws_backup_selection" "data" {
  name         = "${local.name}-data"
  plan_id      = aws_backup_plan.daily.id
  iam_role_arn = aws_iam_role.backup.arn
  resources = concat(
    [for db in aws_db_instance.main : db.arn],
    [aws_s3_bucket.storage.arn],
  )
}

output "database_endpoints" {
  description = "Writer endpoints by database (shared, dedicated-<key>)"
  value       = { for k, db in aws_db_instance.main : k => db.address }
}
