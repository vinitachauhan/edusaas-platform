# Live classes (ADR 0012): one LiveKit deployment per region, Track Egress and the
# media worker (encode and QC). Off until var.media is set.
#
# - The SFU runs on EC2 with host networking: WebRTC needs a public IP and a UDP port
#   range per node, which Fargate cannot give. Signalling (wss://) goes through a
#   network load balancer that ends TLS; media goes straight to each node.
# - Nodes share state through the region's Valkey, so a room can span nodes.
# - Egress and the media worker are ECS services like the API and worker. Egress
#   writes raw tracks to the region bucket with its own IAM role (no keys).

variable "media" {
  description = <<-EOT
    Live classes (ADR 0012); null leaves them out. Images by digest. keys_secret_arn
    holds JSON {"api_key": "...", "api_secret": "<32+ characters>"}; the API, the SFU
    and egress all read that one secret. domain is the SFU's public name
    (live-<region>.<base domain>), which certificate_arn must cover. webhook_url is
    https://<region API>/v1/live-webhook.
  EOT
  type = object({
    livekit_image      = string
    egress_image       = string
    media_worker_image = string
    domain             = string
    keys_secret_arn    = string
    webhook_url        = string
    instance_type      = optional(string, "c7g.2xlarge")
    sfu_nodes          = optional(number, 2)
    egress_tasks       = optional(number, 2)
    media_worker_tasks = optional(number, 1)
  })
  default = null
  validation {
    condition     = var.media == null ? true : alltrue([for i in [var.media.livekit_image, var.media.egress_image, var.media.media_worker_image] : can(regex("@sha256:[0-9a-f]{64}$", i))])
    error_message = "Pin images by digest (...@sha256:<64 hex>), the digest the release signed: a tag can be pointed at an unsigned image."
  }
}

locals {
  media_on = var.media != null && var.certificate_arn != null
  media    = var.media
}

# --- SFU nodes ------------------------------------------------------------------

resource "aws_security_group" "sfu" {
  count       = local.media_on ? 1 : 0
  name        = "${local.name}-sfu"
  description = "LiveKit SFU nodes"
  vpc_id      = aws_vpc.main.id
  ingress {
    description = "Signalling from the load balancer (client IPs not preserved)"
    from_port   = 7880
    to_port     = 7880
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }
  ingress {
    description = "WebRTC over TCP (fallback for networks that block UDP)"
    from_port   = 7881
    to_port     = 7881
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    description = "WebRTC media"
    from_port   = 50000
    to_port     = 60000
    protocol    = "udp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
  tags = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "redis_from_sfu" {
  count                        = local.media_on ? 1 : 0
  security_group_id            = aws_security_group.data.id
  referenced_security_group_id = aws_security_group.sfu[0].id
  description                  = "Redis from the SFU nodes"
  ip_protocol                  = "tcp"
  from_port                    = 6379
  to_port                      = 6379
}

resource "aws_iam_role" "sfu" {
  count              = local.media_on ? 1 : 0
  name               = "${local.name}-sfu"
  assume_role_policy = data.aws_iam_policy_document.ec2_assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "ec2_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role_policy_attachment" "sfu_ssm" {
  count      = local.media_on ? 1 : 0
  role       = aws_iam_role.sfu[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "sfu" {
  count = local.media_on ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.media.keys_secret_arn]
  }
  statement {
    actions   = ["kms:Decrypt"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "sfu" {
  count  = local.media_on ? 1 : 0
  role   = aws_iam_role.sfu[0].id
  policy = data.aws_iam_policy_document.sfu[0].json
}

resource "aws_iam_instance_profile" "sfu" {
  count = local.media_on ? 1 : 0
  name  = "${local.name}-sfu"
  role  = aws_iam_role.sfu[0].name
}

data "aws_ssm_parameter" "al2023_arm64" {
  count = local.media_on ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_launch_template" "sfu" {
  count         = local.media_on ? 1 : 0
  name_prefix   = "${local.name}-sfu-"
  image_id      = data.aws_ssm_parameter.al2023_arm64[0].value
  instance_type = local.media.instance_type
  # Media goes straight to each node, so each needs a public address.
  network_interfaces {
    associate_public_ip_address = true
    security_groups             = [aws_security_group.sfu[0].id]
  }
  iam_instance_profile {
    arn = aws_iam_instance_profile.sfu[0].arn
  }
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 20
      volume_type = "gp3"
      encrypted   = true
    }
  }
  # The keys come from Secrets Manager at boot; nothing secret is in the user data.
  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euo pipefail
    dnf install -y docker jq
    systemctl enable --now docker
    KEYS=$(aws secretsmanager get-secret-value --region ${data.aws_region.current.region} \
      --secret-id '${local.media.keys_secret_arn}' --query SecretString --output text)
    install -d -m 700 /etc/livekit
    {
      echo "port: 7880"
      echo "rtc:"
      echo "  tcp_port: 7881"
      echo "  port_range_start: 50000"
      echo "  port_range_end: 60000"
      echo "  use_external_ip: true"
      echo "redis:"
      echo "  address: ${aws_elasticache_replication_group.main.primary_endpoint_address}:6379"
      echo "  use_tls: true"
      echo "keys:"
      echo "  $(echo "$KEYS" | jq -r .api_key): $(echo "$KEYS" | jq -r .api_secret)"
      echo "webhook:"
      echo "  api_key: $(echo "$KEYS" | jq -r .api_key)"
      echo "  urls:"
      echo "    - ${local.media.webhook_url}"
      echo "room:"
      echo "  empty_timeout: 600"
    } > /etc/livekit/livekit.yaml
    chmod 600 /etc/livekit/livekit.yaml
    docker run -d --name livekit --restart unless-stopped --network host \
      -v /etc/livekit:/etc/livekit:ro '${local.media.livekit_image}' --config /etc/livekit/livekit.yaml
  EOT
  )
  tag_specifications {
    resource_type = "instance"
    tags          = merge(local.tags, { Name = "${local.name}-sfu" })
  }
  tags = local.tags
}

resource "aws_lb" "sfu" {
  count              = local.media_on ? 1 : 0
  name               = "${local.name}-sfu"
  load_balancer_type = "network"
  subnets            = aws_subnet.public[*].id
  tags               = local.tags
}

resource "aws_lb_target_group" "sfu" {
  count              = local.media_on ? 1 : 0
  name               = "${local.name}-sfu"
  port               = 7880
  protocol           = "TCP"
  vpc_id             = aws_vpc.main.id
  preserve_client_ip = "false"
  # Let a class in progress finish its signalling before a node is replaced.
  deregistration_delay = 300
  health_check {
    protocol = "HTTP"
    path     = "/"
    port     = "7880"
  }
  tags = local.tags
}

resource "aws_lb_listener" "sfu" {
  count             = local.media_on ? 1 : 0
  load_balancer_arn = aws_lb.sfu[0].arn
  port              = 443
  protocol          = "TLS"
  certificate_arn   = var.certificate_arn
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.sfu[0].arn
  }
}

resource "aws_autoscaling_group" "sfu" {
  count               = local.media_on ? 1 : 0
  name_prefix         = "${local.name}-sfu-"
  min_size            = local.media.sfu_nodes
  max_size            = local.media.sfu_nodes * 2
  desired_capacity    = local.media.sfu_nodes
  vpc_zone_identifier = aws_subnet.public[*].id
  target_group_arns   = [aws_lb_target_group.sfu[0].arn]
  health_check_type   = "ELB"
  launch_template {
    id      = aws_launch_template.sfu[0].id
    version = aws_launch_template.sfu[0].latest_version
  }
  instance_refresh {
    strategy = "Rolling"
    preferences {
      min_healthy_percentage = 100
      max_healthy_percentage = 200
    }
  }
  tag {
    key                 = "Name"
    value               = "${local.name}-sfu"
    propagate_at_launch = true
  }
}

# --- Egress and the media worker -------------------------------------------------

resource "aws_cloudwatch_log_group" "media" {
  for_each          = local.media_on ? toset(["egress", "media-worker"]) : toset([])
  name              = "/edusaas/${var.environment}/${var.region_code}/${each.key}"
  retention_in_days = 90
  kms_key_id        = aws_kms_key.data.arn
  tags              = local.tags
}

resource "aws_iam_role" "egress" {
  count              = local.media_on ? 1 : 0
  name               = "${local.name}-egress"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
  tags               = local.tags
}

data "aws_iam_policy_document" "egress" {
  count = local.media_on ? 1 : 0
  statement {
    actions   = ["s3:PutObject", "s3:AbortMultipartUpload"]
    resources = ["${aws_s3_bucket.storage.arn}/*"]
  }
  statement {
    actions   = ["kms:Encrypt", "kms:GenerateDataKey"]
    resources = [aws_kms_key.data.arn]
  }
}

resource "aws_iam_role_policy" "egress" {
  count  = local.media_on ? 1 : 0
  role   = aws_iam_role.egress[0].id
  policy = data.aws_iam_policy_document.egress[0].json
}

data "aws_iam_policy_document" "media_secrets" {
  count = local.media_on ? 1 : 0
  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [local.media.keys_secret_arn]
  }
}

resource "aws_iam_role_policy" "media_secrets" {
  count  = local.media_on ? 1 : 0
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.media_secrets[0].json
}

resource "aws_ecs_task_definition" "egress" {
  count                    = local.media_on ? 1 : 0
  family                   = "${local.name}-egress"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 2048
  memory                   = 4096
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.egress[0].arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64" # the egress image is published for amd64
  }
  container_definitions = jsonencode([{
    name      = "egress"
    image     = local.media.egress_image
    essential = true
    # The config is assembled at start from the key secret's two fields, so the task
    # definition holds no secret.
    entryPoint = ["/bin/sh", "-c"]
    command = [join("\n", [
      "set -e",
      "export EGRESS_CONFIG_BODY=\"api_key: $LK_API_KEY",
      "api_secret: $LK_API_SECRET",
      "ws_url: wss://${local.media.domain}",
      "redis:",
      "  address: ${aws_elasticache_replication_group.main.primary_endpoint_address}:6379",
      "  use_tls: true",
      "s3:",
      "  region: ${data.aws_region.current.region}",
      "  bucket: ${aws_s3_bucket.storage.bucket}\"",
      "exec egress",
    ])]
    secrets = [
      { name = "LK_API_KEY", valueFrom = "${local.media.keys_secret_arn}:api_key::" },
      { name = "LK_API_SECRET", valueFrom = "${local.media.keys_secret_arn}:api_secret::" },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.media["egress"].name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "egress"
      }
    }
  }])
  tags = local.tags
}

resource "aws_ecs_task_definition" "media_worker" {
  count                    = local.media_on ? 1 : 0
  family                   = "${local.name}-media-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 8192
  memory                   = 16384
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.app.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64" # the ffmpeg build in the image is amd64
  }
  ephemeral_storage {
    size_in_gib = 100
  }
  container_definitions = jsonencode([{
    name        = "media-worker"
    image       = local.media.media_worker_image
    essential   = true
    stopTimeout = 120
    environment = [for k, v in merge(local.common_env, { MEDIA_TRANSCODER = "ffmpeg", MEDIA_ENCODER = "svt" }) : { name = k, value = v }]
    secrets = [for k, arn in var.app_secrets : { name = k, valueFrom = arn }
    if contains(["DATABASE_URL", "STORAGE_SIGNING_SECRET"], k)]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.media["media-worker"].name
        awslogs-region        = data.aws_region.current.region
        awslogs-stream-prefix = "media-worker"
      }
    }
  }])
  tags = local.tags
}

resource "aws_ecs_service" "media" {
  for_each = { for k, v in {
    egress       = { task = try(aws_ecs_task_definition.egress[0].arn, ""), count = try(local.media.egress_tasks, 0) }
    media-worker = { task = try(aws_ecs_task_definition.media_worker[0].arn, ""), count = try(local.media.media_worker_tasks, 0) }
  } : k => v if local.media_on }
  name                               = each.key
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = each.value.task
  desired_count                      = each.value.count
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

output "sfu" {
  description = "Point the SFU domain (CNAME) at load_balancer; give the API LIVEKIT_URL"
  value = local.media_on ? {
    load_balancer = try(aws_lb.sfu[0].dns_name, null)
    livekit_url   = "wss://${try(local.media.domain, "")}"
  } : null
}
