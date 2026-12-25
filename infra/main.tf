# rovo が使う Cloudflare のリソース。docs/deploy.md の 7・9・10 節に対応する。
# 作らないもの: MCP Server Portal / Access（別のインフラの管理側）、Anthropic の API キー（AI Gateway の画面で BYOK）、
# Worker 本体（wrangler deploy）、Worker の secret（mise run deploy:secrets）。

locals {
  archive_bucket = "${var.name_prefix}-archive"
  audit_bucket   = "${var.name_prefix}-audit"
  script_names   = [var.worker_names.gateway, var.worker_names.agent, var.worker_names.web]
}

# ---- 作り直しと削除の禁止 -----------------------------------------------------
# 下の 6 つは lifecycle の prevent_destroy = true で、作り直しと terraform destroy を plan の段階でエラーにする
# （依存の自動更新のように、人が plan を読まずに apply する経路でも止まるようにするため）。
#   - R2 のバケット 2 つ、KV、AI Gateway 2 つ: 作り直すと中身（アーカイブ・監査ログ・OAuth の状態・
#     ゲートウェイのログと BYOK の設定）が失われ、戻せない
#   - gateway の読み取り用トークン: 作り直すと値が変わる。apply も deploy も成功したまま、
#     gateway だけが古い値を持ち続ける（deploy:secrets は入っている secret を上書きしない）
# 資源のブロックごと消すと、この守りも一緒に消える。意図して作り直す・消す手順は README.md。

# ---- R2 ---------------------------------------------------------------------

# gateway の LOGS（終端になったタスクのコピー）。公開設定（r2.dev・カスタムドメイン）は作らないので非公開。
resource "cloudflare_r2_bucket" "archive" {
  account_id = var.account_id
  name       = local.archive_bucket

  lifecycle {
    prevent_destroy = true
  }
}

# 監査ログの Logpush の宛先。非公開。
resource "cloudflare_r2_bucket" "audit" {
  account_id = var.account_id
  name       = local.audit_bucket

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "archive" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.archive.name

  rules = [{
    id         = "expire-archive"
    enabled    = true
    conditions = { prefix = "" }
    delete_objects_transition = {
      condition = {
        type    = "Age"
        max_age = var.archive_retention_days * 86400
      }
    }
  }]
}

resource "cloudflare_r2_bucket_lifecycle" "audit" {
  account_id  = var.account_id
  bucket_name = cloudflare_r2_bucket.audit.name

  rules = [{
    id         = "expire-audit"
    enabled    = true
    conditions = { prefix = "" }
    delete_objects_transition = {
      condition = {
        type    = "Age"
        max_age = var.audit_retention_days * 86400
      }
    }
  }]
}

# ---- KV ---------------------------------------------------------------------

# gateway の OAUTH_KV
resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.account_id
  title      = "${var.name_prefix}-oauth"

  lifecycle {
    prevent_destroy = true
  }
}

# ---- AI Gateway -------------------------------------------------------------
# 認証は付ける（BYOK の前提）。agent と web は AI バインディングと AI_GATEWAY_ID だけで呼び（web は下の web 専用の Gateway）、
# バインディングからの呼び出しは認証済みとして扱われるので、gateway token の secret は要らない。
# Anthropic の API キーは Terraform に入れず、AI Gateway の画面で BYOK として登録する。
# byok_only: キーが無いときに Unified Billing（Cloudflare のクレジット）へ流さず、400 で止める。
# （Claude 用。web の Web Search 用の Gateway は下の cloudflare_ai_gateway.web で、byok_only にしない）
# キャッシュは切る（TTL 0。モデルの応答を使い回さない）。レート制限は切る（0 = 無効）。
# 費用の上限は gateway の MONTHLY_BUDGET_USD / TASK_BUDGET_USD が担う。

resource "cloudflare_ai_gateway" "this" {
  account_id = var.account_id
  id         = "${var.name_prefix}-gateway"

  authentication             = true
  byok_only                  = true
  collect_logs               = var.ai_gateway_collect_logs
  log_classification         = var.ai_gateway_log_classification
  cache_ttl                  = 0
  cache_invalidate_on_update = false
  rate_limiting_interval     = 0
  rate_limiting_limit        = 0

  lifecycle {
    prevent_destroy = true
  }
}

# web 専用の AI Gateway。Web Search API（env.AI.websearch。既定の provider は linkup）は、Gateway に provider のキーが
# 無いときは AI Gateway のクレジットで払う。byok_only の Gateway では「キーが無いのでクレジットへは流さない」と
# 400（web_search_byok_not_configured）で断られ、web_search が必ず失敗する。そのため、byok_only にした上の
# Gateway（Claude 用。agent と gateway が使う）とは分け、こちらは byok_only = false にする。
# web が呼ぶのは Web Search API と Clef（Workers AI。キーは要らない）だけで、Claude は呼ばない。
# 認証・ログ・キャッシュ・レート制限は上の Gateway と揃える。

resource "cloudflare_ai_gateway" "web" {
  account_id = var.account_id
  id         = "${var.name_prefix}-web-gateway"

  authentication             = true
  byok_only                  = false
  collect_logs               = var.ai_gateway_collect_logs
  log_classification         = var.ai_gateway_log_classification
  cache_ttl                  = 0
  cache_invalidate_on_update = false
  rate_limiting_interval     = 0
  rate_limiting_limit        = 0

  lifecycle {
    prevent_destroy = true
  }
}

# ---- Logpush（監査ログ） ------------------------------------------------------

# 権限は R2 のバケット内オブジェクトの書き込みだけ。対象は監査用バケットだけ。
data "cloudflare_api_token_permission_groups_list" "r2_item_write" {
  count = var.r2_item_write_permission_group_id == null ? 1 : 0
  name  = "Workers R2 Storage Bucket Item Write"
}

locals {
  # 名前の完全一致で選ぶ。見つからなければ plan で止まる（添字が範囲外）。
  r2_item_write_permission_group_id = coalesce(
    var.r2_item_write_permission_group_id,
    try([for g in data.cloudflare_api_token_permission_groups_list.r2_item_write[0].result : g.id if g.name == "Workers R2 Storage Bucket Item Write"][0], null),
  )
}

resource "cloudflare_api_token" "logpush" {
  name = "${var.name_prefix}-logpush-audit-r2"

  policies = [{
    effect            = "allow"
    permission_groups = [{ id = local.r2_item_write_permission_group_id }]
    resources = jsonencode({
      "com.cloudflare.edge.r2.bucket.${var.account_id}_default_${cloudflare_r2_bucket.audit.name}" = "*"
    })
  }]
}

# ---- gateway の読み取り用トークン（D10b / D12） --------------------------------

# gateway の secret（CLOUDFLARE_API_TOKEN）。名前は "ai-gateway-read" のままだが、実態は読み取り専用の 2 つの権限:
#   1. 「AI Gateway Read」: AI Gateway のプロバイダーキー（BYOK）の一覧と、クレジット残高を読む（D10b / ダッシュボードの M9）
#   2. 「Account Analytics Read」: ダッシュボードの Cloudflare の概要が GraphQL Analytics API を読む（コンテナ・Workers・
#      AI Gateway・Workers AI の集計。M9 / D13 案 B）
# 名前（と resource のアドレス）を変えるとトークンが再作成されて値が変わる（`deploy:secrets --rotate` が要る）ので、変えない。
# 対象はこのアカウントだけ。値は sensitive の output にして、
# `mise run deploy:secrets` が `terraform output -raw` で wrangler secret put に流す（画面にも引数にも出さない）。
data "cloudflare_api_token_permission_groups_list" "ai_gateway_read" {
  count = var.ai_gateway_read_permission_group_id == null ? 1 : 0
  name  = "AI Gateway Read"
}

data "cloudflare_api_token_permission_groups_list" "account_analytics_read" {
  count = var.account_analytics_read_permission_group_id == null ? 1 : 0
  name  = "Account Analytics Read"
}

locals {
  # 名前の完全一致で選ぶ。見つからなければ null になり、下のトークンの precondition で plan が止まる。
  account_analytics_read_permission_group_id = var.account_analytics_read_permission_group_id != null ? var.account_analytics_read_permission_group_id : try([for g in data.cloudflare_api_token_permission_groups_list.account_analytics_read[0].result : g.id if g.name == "Account Analytics Read"][0], null)
  ai_gateway_read_permission_group_id        = var.ai_gateway_read_permission_group_id != null ? var.ai_gateway_read_permission_group_id : try([for g in data.cloudflare_api_token_permission_groups_list.ai_gateway_read[0].result : g.id if g.name == "AI Gateway Read"][0], null)
}

resource "cloudflare_api_token" "ai_gateway_read" {
  name = "${var.name_prefix}-gateway-ai-gateway-read"

  policies = [{
    effect = "allow"
    permission_groups = [
      { id = local.ai_gateway_read_permission_group_id },
      { id = local.account_analytics_read_permission_group_id },
    ]
    resources = jsonencode({
      "com.cloudflare.api.account.${var.account_id}" = "*"
    })
  }]

  lifecycle {
    prevent_destroy = true

    # 権限グループが名前で見つからない（名前が変わった・API の権限が足りない）まま、権限の欠けたトークンを作らない
    precondition {
      condition     = local.ai_gateway_read_permission_group_id != null
      error_message = "権限グループ「AI Gateway Read」が見つからない。ai_gateway_read_permission_group_id に ID を指定する。"
    }
    precondition {
      condition     = local.account_analytics_read_permission_group_id != null
      error_message = "権限グループ「Account Analytics Read」が見つからない。account_analytics_read_permission_group_id に ID を指定する。"
    }
  }
}

# R2 を宛先にした Logpush の資格情報は、API トークンから作る S3 互換の鍵:
# access-key-id はトークンの id、secret-access-key はトークンの値の SHA-256。
resource "cloudflare_logpush_job" "audit" {
  account_id = var.account_id
  name       = "${var.name_prefix}-audit"
  dataset    = "workers_trace_events"
  enabled    = var.logpush_enabled

  destination_conf = join("", [
    "r2://${cloudflare_r2_bucket.audit.name}/workers_trace_events/{DATE}",
    "?account-id=${var.account_id}",
    "&access-key-id=${cloudflare_api_token.logpush.id}",
    "&secret-access-key=${sha256(cloudflare_api_token.logpush.value)}",
  ])

  # 絞らないと、アカウントの全 Worker のログが入る。
  filter = jsonencode({
    where = {
      key      = "ScriptName"
      operator = "in"
      value    = local.script_names
    }
  })

  output_options = {
    field_names      = ["Event", "EventTimestampMs", "Exceptions", "Logs", "Outcome", "ScriptName"] # API の並び（アルファベット順）に合わせる
    timestamp_format = "rfc3339"
  }
}
