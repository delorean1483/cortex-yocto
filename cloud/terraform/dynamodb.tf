# ── DynamoDB: maintenance records ─────────────────────────────────────────────
resource "aws_dynamodb_table" "maintenance" {
  name         = "${var.project}-${var.env}-maintenance"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "unit"
  range_key    = "ts"

  attribute {
    name = "unit"
    type = "S"
  }

  attribute {
    name = "ts"
    type = "N"
  }

  deletion_protection_enabled = true

  point_in_time_recovery {
    enabled = true
  }

  tags = { Project = var.project }
}

# ── DynamoDB: user roles ───────────────────────────────────────────────────────
# Stores role (admin/fm/maint/eu) for each Cognito user.
# Kept separate from Cognito so roles can be updated without schema constraints.
resource "aws_dynamodb_table" "users" {
  name         = "${var.project}-${var.env}-users"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "email"

  attribute {
    name = "email"
    type = "S"
  }

  deletion_protection_enabled = true

  point_in_time_recovery {
    enabled = true
  }

  tags = { Project = var.project }
}

# ── DynamoDB: fleets ──────────────────────────────────────────────────────────
resource "aws_dynamodb_table" "fleets" {
  name         = "${var.project}-${var.env}-fleets"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "fleet_id"

  attribute {
    name = "fleet_id"
    type = "S"
  }

  deletion_protection_enabled = true

  point_in_time_recovery {
    enabled = true
  }

  tags = { Project = var.project }
}

# ── DynamoDB: which fleet each unit is in ─────────────────────────────────────
# One item per assigned unit; no item means unassigned. The index only builds
# lists: a decision about one unit reads the table (cloud/lambda/api/access.js).
resource "aws_dynamodb_table" "units" {
  name         = "${var.project}-${var.env}-units"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "unit"

  attribute {
    name = "unit"
    type = "S"
  }

  attribute {
    name = "fleet_id"
    type = "S"
  }

  global_secondary_index {
    name            = "fleet_id-index"
    hash_key        = "fleet_id"
    projection_type = "ALL"
  }

  deletion_protection_enabled = true

  point_in_time_recovery {
    enabled = true
  }

  tags = { Project = var.project }
}

# ── DynamoDB: assigned unit locations (Fleet map) ─────────────────────────────
# One item per unit. Units have no GPS yet, so an admin assigns each a location.
resource "aws_dynamodb_table" "unit_locations" {
  name         = "${var.project}-${var.env}-unit-locations"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "unit"

  attribute {
    name = "unit"
    type = "S"
  }

  tags = { Project = var.project }
}

# One item per unit: the low-battery alert state the ingest Lambda keeps
# (cloud/lambda/ingest/battery-check.js). `ver` guards concurrent writes.
resource "aws_dynamodb_table" "battery_alerts" {
  name         = "${var.project}-${var.env}-battery-alerts"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "unit"

  attribute {
    name = "unit"
    type = "S"
  }

  tags = { Project = var.project }
}

# ── IAM: Lambda DynamoDB + Cognito admin access ───────────────────────────────
resource "aws_iam_role_policy" "lambda_dynamodb" {
  name = "${var.project}-${var.env}-lambda-dynamodb"
  role = aws_iam_role.lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "DynamoDBMaintenance"
        Effect = "Allow"
        Action = [
          "dynamodb:PutItem",
          "dynamodb:Query",
          "dynamodb:DeleteItem",
        ]
        Resource = aws_dynamodb_table.maintenance.arn
      },
      {
        Sid    = "DynamoDBUsers"
        Effect = "Allow"
        Action = [
          "dynamodb:PutItem",
          "dynamodb:GetItem",
          "dynamodb:UpdateItem",
          "dynamodb:DeleteItem",
          "dynamodb:Scan",
        ]
        Resource = aws_dynamodb_table.users.arn
      },
      {
        Sid    = "DynamoDBFleets"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:Scan",
          "dynamodb:Query",
        ]
        Resource = aws_dynamodb_table.fleets.arn
      },
      {
        Sid    = "DynamoDBUnits"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:Scan",
          "dynamodb:Query",
        ]
        Resource = aws_dynamodb_table.units.arn
      },
      {
        Sid      = "DynamoDBUnitsIndex"
        Effect   = "Allow"
        Action   = "dynamodb:Query"
        Resource = "${aws_dynamodb_table.units.arn}/index/*"
      },
      {
        Sid    = "DynamoDBUnitLocations"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
          "dynamodb:DeleteItem",
          "dynamodb:Scan",
        ]
        Resource = aws_dynamodb_table.unit_locations.arn
      },
      {
        Sid    = "DynamoDBBatteryAlerts"
        Effect = "Allow"
        Action = [
          "dynamodb:GetItem",
          "dynamodb:PutItem",
        ]
        Resource = aws_dynamodb_table.battery_alerts.arn
      },
      {
        Sid    = "CognitoAdmin"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminDeleteUser",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:ListUsers",
        ]
        Resource = aws_cognito_user_pool.main.arn
      }
    ]
  })
}
