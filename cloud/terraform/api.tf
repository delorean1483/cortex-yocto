
resource "aws_apigatewayv2_api" "main" {
  name          = "${var.project}-${var.env}-api"
  protocol_type = "HTTP"

  cors_configuration {
    allow_origins = ["*"]
    allow_methods = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
    allow_headers = ["Content-Type", "Authorization"]
    max_age       = 300
  }

  tags = { Project = var.project }
}

resource "aws_apigatewayv2_integration" "api" {
  api_id                 = aws_apigatewayv2_api.main.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.api.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "auth_login" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /auth/login"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "auth_refresh" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /auth/refresh"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

# Forgot password: email a code, then the code + a new password (no sign-in)
resource "aws_apigatewayv2_route" "auth_forgot_password" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /auth/forgot-password"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "auth_reset_password" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /auth/reset-password"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_units" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/units"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_telemetry" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/units/{unit}/telemetry"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_faults" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/units/{unit}/faults"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_shadow" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/shadow"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_config" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/config"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

# ── Routes added for the full dashboard (latest snapshot, remote control,
#    reports, users, maintenance). The api Lambda already handles these. ──
resource "aws_apigatewayv2_route" "fleet_latest" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/units/{unit}/latest"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_command" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/units/{unit}/command"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_unit_maintenance" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/units/{unit}/maintenance"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_maintenance_add" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/maintenance"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_reports" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/reports"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_releases" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/releases"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_locations" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/locations"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_unit_location_set" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "PATCH /fleet/units/{unit}/location"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_unit_location_clear" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "DELETE /fleet/units/{unit}/location"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_users_list" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/users"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_users_create" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/users"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_users_update" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "PATCH /fleet/users/{email}"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_users_delete" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "DELETE /fleet/users/{email}"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_users_password" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/users/{email}/password"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

# Fleets, and which fleet a unit is in (admin)
resource "aws_apigatewayv2_route" "fleet_fleets_list" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/fleets"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_fleets_create" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "POST /fleet/fleets"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_unit_fleet_set" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "PUT /fleet/units/{unit}/fleet"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

# The caller's own email-alerts preference (any role)
resource "aws_apigatewayv2_route" "fleet_me_alerts_get" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "GET /fleet/me/alerts"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_route" "fleet_me_alerts_put" {
  api_id    = aws_apigatewayv2_api.main.id
  route_key = "PUT /fleet/me/alerts"
  target    = "integrations/${aws_apigatewayv2_integration.api.id}"
}

resource "aws_apigatewayv2_stage" "prod" {
  api_id      = aws_apigatewayv2_api.main.id
  name        = "$default"
  auto_deploy = true

  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.api_gw.arn
    format          = "$context.requestId $context.identity.sourceIp $context.requestTime $context.httpMethod $context.routeKey $context.status $context.responseLength"
  }

  default_route_settings {
    throttling_burst_limit = 200
    throttling_rate_limit  = 100
  }

  tags = { Project = var.project }
}

resource "aws_cloudwatch_log_group" "api_gw" {
  name              = "/aws/apigateway/${var.project}-${var.env}"
  retention_in_days = 30
  tags              = { Project = var.project }
}

resource "aws_lambda_permission" "api_gw" {
  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}

resource "aws_wafv2_web_acl" "api" {
  name  = "${var.project}-${var.env}-api-waf"
  scope = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "RateLimitLogin"
    priority = 1

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit              = 100
        aggregate_key_type = "IP"

        scope_down_statement {
          byte_match_statement {
            field_to_match {
              uri_path {}
            }
            positional_constraint = "CONTAINS"
            search_string         = "/auth/login"
            text_transformation {
              priority = 0
              type     = "LOWERCASE"
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "RateLimitLogin"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 2

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "AWSManagedRulesCommonRuleSet"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.project}-${var.env}-api-waf"
    sampled_requests_enabled   = true
  }

  tags = { Project = var.project }
}

