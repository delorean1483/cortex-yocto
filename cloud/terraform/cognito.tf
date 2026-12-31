# ── Cognito User Pool ─────────────────────────────────────────────────────────
resource "aws_cognito_user_pool" "main" {
  name = "${var.project}-${var.env}-user-pool"

  # Email is the username
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  deletion_protection = "ACTIVE"

  # Only admins create accounts (the dashboard's Users page); no public sign-up
  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  # Password policy
  password_policy {
    minimum_length                   = 12
    require_uppercase                = true
    require_lowercase                = true
    require_numbers                  = true
    require_symbols                  = true
    temporary_password_validity_days = 7
  }

  # Not used: a person's fleet is stored in the users table (dynamodb.tf), which
  # the API reads. Kept because a pool's schema can't be edited in place.
  schema {
    name                     = "fleet_id"
    attribute_data_type      = "String"
    mutable                  = true
    required                 = false

    string_attribute_constraints {
      min_length = 1
      max_length = 64
    }
  }

  # Account recovery
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  # With alert_from set, account emails (password reset codes) are sent through
  # the SES identity in ses.tf; otherwise Cognito's built-in sender is used.
  # Cognito sends with a service-linked role it creates, so the identity needs no
  # policy. Clearing alert_from later does not switch the pool back: the provider
  # ignores the removal of this block (DEPLOY.md, section 5).
  dynamic "email_configuration" {
    for_each = var.alert_from == "" ? [] : [var.alert_from]
    content {
      email_sending_account = "DEVELOPER"
      source_arn            = aws_sesv2_email_identity.alerts.arn
      from_email_address    = email_configuration.value
    }
  }

  tags = { Project = var.project }
}

# ── Cognito App Client ────────────────────────────────────────────────────────
resource "aws_cognito_user_pool_client" "dashboard" {
  name         = "${var.project}-${var.env}-dashboard-client"
  user_pool_id = aws_cognito_user_pool.main.id

  # No client secret — public client (dashboard + device UI)
  generate_secret = false

  # Auth flows
  explicit_auth_flows = [
    "ALLOW_USER_PASSWORD_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
    "ALLOW_USER_SRP_AUTH"
  ]

  # Token validity
  access_token_validity  = 1   # hours
  id_token_validity      = 1   # hours
  refresh_token_validity = 30  # days

  token_validity_units {
    access_token  = "hours"
    id_token      = "hours"
    refresh_token = "days"
  }

  prevent_user_existence_errors = "ENABLED"

  # A signed-in person can change only their name through this client; admins
  # manage the rest.
  write_attributes = ["name"]
}
