// infra/main.tf の prevent_destroy の検査（node:test。terraform もネットワークも使わない）。
// prevent_destroy が消えても terraform test は通るので、ここで静的に見る。
// 下流は override のファイルで意図して外すことがあるので、upstream の main.tf だけを読む。
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { findUnprotectedResources, PROTECTED_RESOURCES } from "./infra-guards-lib.mjs";

const main = readFileSync(new URL("../infra/main.tf", import.meta.url), "utf8");

const resource = (type, name, body) => `resource "${type}" "${name}" {\n${body}\n}\n`;
const GUARD = "  lifecycle {\n    prevent_destroy = true\n  }";
const others = (except) =>
  PROTECTED_RESOURCES.filter((address) => address !== except)
    .map((address) => resource(...address.split("."), GUARD))
    .join("");
const KV = "cloudflare_workers_kv_namespace.oauth";
/** KV の資源だけを、与えた中身に差し替えた main.tf */
const withKv = (body) => others(KV) + resource(...KV.split("."), body);

describe("本物の infra/main.tf", () => {
  it("守る資源のすべてに prevent_destroy = true がある", () => {
    assert.deepEqual(findUnprotectedResources(main), []);
  });
  it("6 つの行のどれを消しても、その資源が見つかる", () => {
    const line = /^\s*prevent_destroy = true\n/gm;
    const found = [...main.matchAll(line)].map((m) =>
      findUnprotectedResources(main.slice(0, m.index) + main.slice(m.index + m[0].length)),
    );
    assert.ok(found.every((f) => f.length === 1));
    assert.deepEqual(found.flat().sort(), [...PROTECTED_RESOURCES].sort());
  });
});

describe("findUnprotectedResources", () => {
  it("守る資源は 6 つ", () => {
    assert.deepEqual([...PROTECTED_RESOURCES].sort(), [
      "cloudflare_ai_gateway.this",
      "cloudflare_ai_gateway.web",
      "cloudflare_api_token.ai_gateway_read",
      "cloudflare_r2_bucket.archive",
      "cloudflare_r2_bucket.audit",
      "cloudflare_workers_kv_namespace.oauth",
    ]);
  });
  it("資源そのものが無い・名前が変わったときも落とす", () => {
    assert.deepEqual(findUnprotectedResources(others(KV)), [KV]);
    assert.deepEqual(findUnprotectedResources(""), [...PROTECTED_RESOURCES]);
  });
  it("書き方の違い（空白・1 行・引用符なし・後ろのコメント・ほかの設定との同居）は通す", () => {
    for (const body of [
      "lifecycle {\nprevent_destroy=true\n}",
      "lifecycle { prevent_destroy = true }",
      "  lifecycle {\n    prevent_destroy = true # 理由\n  }",
      '  lifecycle {\n    precondition {\n      condition = true\n      error_message = "}"\n    }\n    prevent_destroy = true\n  }',
    ])
      assert.deepEqual(findUnprotectedResources(withKv(body)), [], body);
    const bare = `${others(KV)}resource cloudflare_workers_kv_namespace oauth {\n${GUARD}\n}\n`;
    assert.deepEqual(findUnprotectedResources(bare), []);
  });
  it("効いていない書き方は通さない", () => {
    for (const body of [
      "",
      "lifecycle {\n}",
      "lifecycle {\n prevent_destroy = false\n}",
      "lifecycle {\n # prevent_destroy = true\n}",
      "lifecycle {\n // prevent_destroy = true\n}",
      "/*\nlifecycle {\n prevent_destroy = true\n}\n*/",
      'title = "lifecycle { prevent_destroy = true }"',
      `title = "\${"lifecycle {"} prevent_destroy = true }"`,
      "title = <<EOT\nlifecycle {\n prevent_destroy = true\n}\nEOT",
      "title = <<-EOT\nlifecycle {\n prevent_destroy = true\n}\n  EOT",
      "prevent_destroy = true",
      "lifecycle = {\n prevent_destroy = true\n}",
      "other {\n lifecycle {\n  prevent_destroy = true\n }\n}",
      "lifecycle {\n precondition {\n  prevent_destroy = true\n }\n}",
    ])
      assert.deepEqual(findUnprotectedResources(withKv(body)), [KV], body);
  });
  it("隣の資源の記述では通らない", () => {
    const text = `${withKv("")}${resource("cloudflare_logpush_job", "audit", GUARD)}`;
    assert.deepEqual(findUnprotectedResources(text), [KV]);
  });
  it("R2 のバケット・KV・AI Gateway が増えたら、それも付いていなければ落とす", () => {
    const all = others();
    for (const type of [
      "cloudflare_r2_bucket",
      "cloudflare_workers_kv_namespace",
      "cloudflare_ai_gateway",
    ]) {
      assert.deepEqual(findUnprotectedResources(all + resource(type, "extra", "")), [
        `${type}.extra`,
      ]);
      assert.deepEqual(findUnprotectedResources(all + resource(type, "extra", GUARD)), []);
    }
  });
  it("ほかの種類の資源と data には求めない", () => {
    const text = `${others()}${resource("cloudflare_r2_bucket_lifecycle", "a", "")}${resource("cloudflare_api_token", "logpush", "")}data "cloudflare_r2_bucket" "x" {\n}\n`;
    assert.deepEqual(findUnprotectedResources(text), []);
  });
  it("最後まで読めないときは例外（途中までの結果で通さない）", () => {
    for (const tail of ['resource "a" "b" {', 'locals {\n a = "x\n}', "/* 閉じない", "}"])
      assert.throws(() => findUnprotectedResources(others() + tail), undefined, tail);
  });
});
