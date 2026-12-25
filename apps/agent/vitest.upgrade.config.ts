import { readFileSync, writeFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/*
 * 直前の版が作った状態を、いまの版で開く検査（test/upgrade/）の設定。mise run test:guards:upgrade
 * （scripts/state-upgrade.mjs）から流す。base にこの検査がまだ無いときは、test/upgrade/ とこの設定を base の木に写して使うので、
 * vitest.config.ts を取り込まずに、これだけで完結させる。
 */

// 状態の受け渡し先。workerd の中からはファイルを書けないので、Node で動く service binding の関数で読み書きする
const stateFile = process.env.STATE_UPGRADE_FILE;

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // vitest.config.ts と同じ理由で、遠隔には接続しない（モデルは台本）
      remoteBindings: false,
      miniflare: {
        serviceBindings: {
          WEB: () => new Response("web is not available in upgrade tests", { status: 500 }),
          STATE_STORE: async (request) => {
            if (!stateFile) {
              return new Response(
                "STATE_UPGRADE_FILE がありません。mise run test:guards:upgrade で流してください",
                { status: 500 },
              );
            }
            if (request.method === "PUT") {
              writeFileSync(stateFile, await request.text());
              return new Response(null, { status: 204 });
            }
            return new Response(readFileSync(stateFile, "utf8"));
          },
        },
        bindings: {
          ENVIRONMENT: "test",
          // 32 バイト（0x07 の繰り返し）の base64。テスト専用の値。書く版と開く版で同じでないと、保存した資格情報を読めない
          TOKEN_ENC_KEY: "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=",
        },
      },
    }),
  ],
  test: { include: ["test/upgrade/**/*.upgrade.test.ts"] },
});
