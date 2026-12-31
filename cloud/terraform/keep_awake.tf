# ── Daily keep-awake call to the API Lambda ───────────────────────────────────
# Lambda reclaims the network interface of a VPC function that has been idle for
# 14 days and sets the function to Inactive. The next invocation then fails, and
# so do later ones until the interface is back. One call a day keeps it Active.
# https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html#configuration-vpc-enis
resource "aws_cloudwatch_event_rule" "keep_awake" {
  name                = "${var.project}-${var.env}-api-keep-awake"
  description         = "Calls the API Lambda daily so it never goes Inactive"
  schedule_expression = "rate(1 day)"
  tags                = { Project = var.project }
}

# api.js answers exactly this input (KEEP_AWAKE_SOURCE) before anything else.
resource "aws_cloudwatch_event_target" "keep_awake" {
  rule  = aws_cloudwatch_event_rule.keep_awake.name
  arn   = aws_lambda_function.api.arn
  input = jsonencode({ source = "ecofleet.keep-awake" })
}

resource "aws_lambda_permission" "keep_awake" {
  statement_id  = "AllowKeepAwakeInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.api.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.keep_awake.arn
}
