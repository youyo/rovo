# patches

依存パッケージへのパッチ（pnpm の `patchedDependencies`）。登録は `pnpm-workspace.yaml` の `patchedDependencies`。
`mise run install`（`pnpm install --frozen-lockfile`）で当たる。lockfile には `patch_hash` が入る。

## @earendil-works__pi-ai@1.10.0.patch

- 何を: pi-ai 1.10.0 の `dist/providers/data/cloudflare-ai-gateway.json`（Cloudflare AI Gateway のカタログ）の
  `openai-responses` に `chat:gpt-6.3-astra` を 1 項目足す。ほかの項目は変えない
- なぜ: `openai/gpt-6.3-astra` を選べるようにするため（決裁 07）。agents 0.37.1 の `createAI` と `packages/models` は、
  どちらもこの JSON（`providers/cloudflare-ai-gateway.models`）からモデルと単価を読む。ここに無いモデルは `/run` に乗らない
  （`createAI` が TypeError で拒否する）。pi-ai 1.10.0（2026-12-19 時点の最新）の gateway カタログにも項目が無い。
  1.9.1 用に作ったパッチを、同じ項目のまま 1.10.0 用に作り直した
- 値の出典
  - 形（`api`・`provider`・`baseUrl`・`input`・`compat`・`inputLimits`・`type`）: 同じファイルの `gpt-6.2-astra`（1.9.1 と 1.10.0 で同じ形）
  - 単価・tier・`maxTokens`・`thinkingLevelMap`: pi-ai 1.10.0 の `dist/providers/data/openai.json` の `gpt-6.3-astra`
    （input 8・output 40・cacheRead 0.4・cacheWrite 10、272,000 超の tier は 16 / 60 / 0.8 / 20、maxTokens 128,000、off と minimal は null）
  - `contextWindow`: 272,000
- 試験: `packages/models/test/models.test.ts`（項目の値）、`apps/agent/test/unit/model-access.test.ts`（`/run` に
  `openai/gpt-6.3-astra`・`/v1/responses` で届く）。パッチが当たっていないと、どちらも落ちる
- 版が合わないとき: pnpm 12 は、`patchedDependencies` の版に合うパッケージが無いと `ERR_PNPM_UNUSED_PATCH`、
  パッチが当たらないと `ERR_PNPM_PATCH_FAILED` で install を止める（黙って飛ばさない）。ただし
  - `allowUnusedPatches` を設定しない前提（設定すると、使われないパッチを黙って飛ばす）
  - pi-ai 1.10.0 が別の依存の下に残ったまま、`packages/models` や agents が新しい版を引くと、パッチは 1.10.0 に当たって
    エラーにならない。この場合は上の試験（許可リストの全 id がカタログに cost 付きで存在する・`/run` に届く）が落ちて知らせる
- 外し方
  - 上流の gateway カタログに `gpt-6.3-astra` が載った版に上げるときは、このパッチと `pnpm-workspace.yaml` の登録を消し、
    試験の値を上流の値と照らす
  - 載らないまま pi-ai を上げるときは、`pnpm patch` で作り直す
- 作り方: `pnpm patch @earendil-works/pi-ai@1.10.0 --edit-dir <dir>` で展開し、JSON に項目を足して `pnpm patch-commit <dir>`。
  JSON は 1 行なので、パッチはファイル全体の 1 行の置き換えになる
