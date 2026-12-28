# 更新の手順

動いている rovo を更新する運用者向けの注意。デプロイの全体の手順は [deploy.md](deploy.md)、英語版は [UPGRADING.md](UPGRADING.md)。

## agents 0.38 と pi-durable 1.11（依存の更新）

この更新で、agent の Worker の `agents` は 0.37.1 から 0.38.1 に、`@earendil-works/pi-ai` / `pi-durable`（と chord・pi-schema）は 1.10.0 から 1.11.0 になる。gateway と web の Worker の `agents` も 0.38.1 になる。pi-ai 1.11.0 の gateway カタログに `openai/gpt-6.3-astra` が載ったので（決裁 07）、それを足していたパッチは外した（`patches/` と `pnpm-workspace.yaml` の `patchedDependencies` は消えた）。pi-ai 1.12.0 はまだ使わない。`agents` 0.38.1 は `~1.11.0` を要求し、1.12.0 は 2026-12-25 公開で `minimumReleaseAge`（3 日）の中にある。

状態の移行の検査（`mise run test:guards:upgrade`）は、直前の版が作った回答待ち・完了の agent の状態を、この版で開けることを確かめる。

## agents 0.37 と pi-durable 1.10（依存の更新）

この更新で、agent の Worker の `agents` は 0.36.0 から 0.37.1 に、`@earendil-works/pi-ai` / `pi-durable`（と chord・pi-schema）は 1.9.1 から 1.10.0 になる。gateway と web の Worker の `agents` も 0.37.1 になる。`openai/gpt-6.3-astra` を gateway カタログに足すパッチ（決裁 07）は、pi-ai 1.10.0 の gateway カタログにもまだ載っていないので、1.10.0 用に作り直した（`patches/README.md`）。

この更新に SQLite の表の移行は無い。pi-durable の SQLite のマイグレーションは 1.8・1.9 と同じ版 3 のまま。1.9.1 より前の版から上げる場合は、Pi 1.9 で `pi.live` の版が v4 に上がることも加わる（下の「agent の更新は戻せない」）。1.8.0 より前の版から上げる場合は、末尾の「1.8.0 より前から上げる場合」も読む。

### agent の更新は戻せない

Pi 1.10 は、ツールの呼び出し（`pi.tool` 文書）を新しい版（v5）で動かす。Pi 1.10 で動き始めたツールの呼び出しが残ったまま Pi 1.9 に戻すと、その呼び出しは止まったままになる。1.9.1 より前から上げる場合は、Pi 1.9 が会話ごとの live status（`pi.live` 文書）を新しい版（v4）で保存し、Pi 1.8 はそれを読めないことも加わる。どちらも `agents` の Pi の Harness の説明（`docs/harnesses/pi.md`）にある挙動と同じ。新しい agent が実行中のタスクを 1 つでも進めた後は、古い agent はそのタスクが残したものを扱えない。新しい版が実行中のタスクを進めた後は、**agent の Worker を戻さない**（`wrangler rollback` もダッシュボードの Rollback も使わない）。その時点から、問題は前に進んで直す（直してもう一度デプロイする）しかない。

gateway と web の Worker は `agents` の状態を持たない（gateway が使うのは状態の無い MCP のハンドラーだけ）ので、ほかの更新と同じように戻せる。gateway と agent の間の RPC は、この更新では変わらない。

### 終わったタスクは移行しない

終端（完了・失敗・取消し・予算超過）に達したタスクは、Pi の Harness を開かずに結果を返す（agent は終端の Durable Object に Pi を載せない）。新しい版では何も書かれないので、終わったタスクの `task_result` や `task_wait` を読んでも移行は起きず、今までと同じ内容が返る。そのタスクに残ったジョブ（期限・見張り・Pi の wake）は、Pi を開かずに消える。前の版で書いた Durable Object の状態を開く `apps/agent/test/unit/agent-do-pi18-upgrade.test.ts` と `apps/agent/test/unit/agent-do-pi13-upgrade.test.ts` で確かめている。

新しい agent が触るのは、動き始めたときに実行中・回答待ちのタスク。下の手順で、切り替えの前にそういうタスクが無い状態にするので、新しい agent が最初に進めるタスクは運用者自身の動作確認になる。

### 手順

1. **新しいタスクの受付を止める。** `rovo.config.json` の `vars.gateway` に `"TASK_INTAKE_FROZEN": "true"` を書き、`mise run deploy:config` のあと gateway を再デプロイする（[deploy.md](deploy.md) の 14）。`task_start` と `task_review` は `intake_frozen` を返すようになり、`task_answer`・`task_steer`・`task_cancel`・`task_status`・`task_result`・`task_wait`・`consult` は使えるまま。
2. **終端でない状態がすべて期限切れになるまで待つ。** 終わっていないタスクが無いことの証明はこの待ち時間で行う。凍結の後は新しいタスクが始まらず、終端でない状態にはどれもコードで上限がある。実行は最長 2 時間で止まる（`AGENT_DEADLINE_MS`、`apps/gateway/src/tasks/task-do.ts:109`）。いちばん長いのは回答待ちで、agent が 24 時間で `input_timeout` の終端にし（`MAX_INPUT_WAIT_MS`、`apps/agent/src/agent-do.ts:407`。`INPUT_TIMEOUT_MS`、`apps/gateway/src/tasks/task-do.ts:119`）、gateway は agent にさらに 10 分の猶予を与えてから自分で終える（`INPUT_TIMEOUT_GRACE_MS`、`apps/gateway/src/tasks/task-do.ts:120`）。したがって**凍結から 24 時間 10 分**待つ。待つ間に回答されたタスクや新しく質問したタスクがあれば、最後の質問から 24 時間 10 分、最後に実行が始まってから 2 時間が過ぎるまで待つ。
3. **タスクの一覧でも確かめる（補助の確認）。** ダッシュボードのチーム、または利用者それぞれの `task_list` で、実行中・回答待ち・準備中のタスクが無いことを見る。この件数は「無い」ことの証明にはならない: ダッシュボードに出るのは見ている人が読めるリポジトリのタスクだけで、`repository_id` が記録されていない（NULL の）タスクは出ず、索引は各タスクが非同期に更新する。根拠は手順 2 の待ち時間とする。
   終端に達したタスクが、自分の後始末（PR の更新の finalize・archive・agent への cancel の再送）を続けていてもよい。終端の Durable Object に Pi を載せない変更（#196）から、終端の agent の Durable Object は Pi の Harness を開かないので、この後始末で新しい版の保存は起きない。
4. **凍結したままデプロイする。** `TASK_INTAKE_FROZEN` を残したまま、いつもどおり `mise run deploy:all`（web → agent → gateway）でデプロイする。1.8.0 より前から上げるのでなければ、この更新で `rovo.config.json` を直す必要は無い（末尾の節を参照）。
5. **凍結したまま動作を確かめる。** Anthropic のモデルと Gemini のモデルで `consult` を 1 回ずつ呼び、更新の前に終わったタスクの `task_result` を読む。OpenAI の鍵を設定していれば、OpenAI のモデルでも `consult` を 1 回呼ぶ（鍵とアカウントの残高に左右されるので、OpenAI を使わない環境では省く）。どれかが失敗したら凍結を解かず、前に進めて直す（直したものをデプロイする。agent は戻さない）。
6. **凍結を解く。** `vars.gateway` から `TASK_INTAKE_FROZEN` を消して（または `"false"` にして）`mise run deploy:config` のあと gateway を再デプロイする。利用者への再開の連絡はまだしない。
7. **運用者が新しいタスクを 1 件だけ動かす。** ツールの実行・検証・完了・PR の作成と、`task_result` が返ることを確かめる。失敗したら、すぐに凍結を戻してよい（凍結は版を変えないので安全）。修正は前に進めて出す。6 と 7 の間に利用者のタスクが入っても、それは新しい Durable Object なので、失敗はそのタスクの中に閉じる。新しい agent が最初のタスクを動かした時点から、agent は戻せなくなる。
8. **7 が通ってから、利用者に再開を伝える。**

agent のデプロイが成功して gateway のデプロイが失敗したときは、凍結したまま gateway を直してデプロイし直す。この更新では gateway と agent の間の RPC は変わっていないので、その間も前の gateway が新しい agent と動く。agent は戻さない。

## 1.8.0 より前から上げる場合

`agents` 0.28.1・pi-ai / pi-durable 1.3.0 のまま（1.8.0 への更新をしていない）の環境から、この更新へ直接上げるときは、次の内容も加わる。`rovo.config.json` の変更は、上の手順 4 のデプロイの前に済ませる。

### SQLite の表の移行（1.3 から 1.8）

新しい agent が、実行中のタスクの Pi の状態を初めて開くと、Pi はその Durable Object の SQLite の表（`pi_*`）を schema の版 1 から 3 に移行し、`agents` はジョブの表（`cf_agents_jobs`）に列を足す。古い agent は移行した表を読めない。agent を戻さない理由がもう 1 つ増える。終端のタスクの `pi_*` の表は版 1 のまま。

この飛び越えでは、実行中のタスクが再開できないこともある: Claude のタスクはモデルを古い id で持っていて、新しい agent はそれを引けないので、回答するとモデルを呼ばずに `failed`（`model_error: no_model`）で終わる。手順の凍結と待ち時間で、そういうタスクが無い状態にする。

### モデルの変更

- **`workers-ai/@cf/nvidia/nemotron-3-120b-a12b` を許可リストから外した。** pi-ai 1.7.0 でカタログから消えたため。`rovo.config.json` では次の 3 つのキーに出うる。`mise run deploy:config` がそれぞれを var の `AGENT_MODEL`・`AGENT_MODELS`・`MODEL_EFFORTS` にする（`scripts/deploy-config-lib.mjs:481`）。
  - `models.list` と `models.efforts`: 残っていても、その項目は無視されてログに出る（`agent_models_ignored` / `model_efforts_ignored`）だけで、Worker の起動は失敗しない。消す。
  - `models.default`: **残っている許可モデルに置き換える。** 既定のモデルは許可リストにあるときだけ使えるモデルに足される（`packages/models/src/index.ts:376`）。gateway は `model` の省略時に `AGENT_MODEL` を使う（`apps/gateway/src/models.ts:149`）。既定が nemotron のままだと、`model` を省略したタスクは agent が知らないモデルを求めることになる。さらに `models.list` に許可モデルが 1 つも残っていなければ、`task_start` と `consult` は使えなくなる。

  例（nemotron を既定にしていた環境）:

  ```json
  "models": {
    "default": "workers-ai/@cf/openai/gpt-oss-120b",
    "list": ["workers-ai/@cf/openai/gpt-oss-120b", "workers-ai/@cf/qwen/qwen3.8-27b"],
    "efforts": { "workers-ai/@cf/openai/gpt-oss-120b": "low" }
  }
  ```
- **Claude Sonnet 5.5 と Opus 5.5 は、思考レベル `off` を受け付けなくなった。** pi-ai 1.6.1 から、この 2 つは思考を止められないモデルになった。この 2 つに `task_start` の `effort: "off"` を渡すと `invalid_input`（message に使えるレベルが出る）になり、`MODEL_EFFORTS` の `off` の項目は無視されて既定のレベル（Sonnet は `high`、Opus は `medium`）に戻る（`off` より費用が増える）。Haiku 5.5 は `off` を受け付けるまま。`models.efforts` にある Sonnet 5.5・Opus 5.5 の `off` は消す。
- **Gemma 4（`workers-ai/@cf/google/gemma-4-26b-a4b-it`）** は `off`・`minimal`・`low`・`medium`・`high` を受け付けるようになった。既定は `high` のまま。
- rovo のモデルの id は変わらない。内部では、agent が Claude のモデルをカタログのドット表記の id（例: `anthropic/claude-sonnet-5.5`）で `agents` に渡し、Claude と OpenAI の呼び出しは AI Gateway の universal endpoint ではなく AI バインディングの `run` を通るようになった。
