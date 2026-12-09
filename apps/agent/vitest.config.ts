import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // ai バインディングは常にリモートに接続する設定で、接続（remote proxy session）が全テスト終了後も
      // 残り「Vite server が終了しない」警告の原因になる。Unit は台本付き fake モデルで実 AI を呼ばないので、リモート接続は不要。
      remoteBindings: false,
      miniflare: {
        // wrangler.jsonc の WEB は別 Worker（rovo-web）への service binding。Unit では web を起動しないので、
        // 呼ばれたらエラーにするだけの関数に差し替える。web を使うテストは fake を直接差し込む。
        serviceBindings: {
          WEB: () => new Response("web is not available in unit tests", { status: 500 }),
        },
        bindings: {
          ENVIRONMENT: "test",
          // D10: タスクごとに選べるモデル（Unit 用。wrangler.jsonc の既定は空 = AGENT_MODEL だけ）
          AGENT_MODELS:
            "anthropic/claude-sonnet-5-5,anthropic/claude-haiku-5-5,openai/gpt-6-sol,workers-ai/@cf/openai/gpt-oss-120b,workers-ai/@cf/google/gemma-4-26b-a4b-it,google/gemini-4-hydrogen",
          // 32 バイト（0x07 の繰り返し）の base64。Unit 専用の値
          TOKEN_ENC_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
        },
      },
    }),
  ],
  test: { include: ["test/unit/**/*.test.ts"] },
});
