# 更新の手順

動いている rovo を更新する運用者向けの注意。デプロイの全体の手順は [deploy.md](deploy.md)、英語版は [UPGRADING.md](UPGRADING.md)。

## agents 0.35 と pi-durable 1.8（依存の更新）

この更新で、agent の Worker の `agents` は 0.28.1 から 0.35.0 に、`@earendil-works/pi-ai` / `pi-durable` は 1.3.0 から 1.8.0 になる（gateway と web の Worker の `agents` も 0.35.0 になる）。

### agent の更新は戻せない

新しい agent が、実行中のタスクの Pi の状態を初めて開くと、Pi はその Durable Object の SQLite の表（`pi_*`）を schema の版 1 から 3 に移行し、`agents` はジョブの表（`cf_agents_jobs`）に列を足す。古い agent は移行した表を読めない。新しい版が実行中のタスクを 1 つでも扱った後は、**agent の Worker を戻さない**（`wrangler rollback` もダッシュボードの Rollback も使わない）。agent を切り替えた時点から、問題は前に進んで直す（直してもう一度デプロイする）しかない。

gateway と web の Worker は `agents` の状態を持たない（gateway が使うのは状態の無い MCP のハンドラーだけ）ので、ほかの更新と同じように戻せる。

### 終わったタスクは移行しない

終端（完了・失敗・取消し・予算超過）に達したタスクは、二度と Pi を読み込まない（agent は終端の Durable Object に Pi を載せない）。`pi_*` の表は版 1 のままで、`task_result` と `task_wait` は今までと同じ内容を返す。そのタスクに残ったジョブ（期限・見張り・Pi の wake）は、Pi を開かずに消える。前の版で書いた Durable Object の状態を開く `apps/agent/test/unit/agent-do-pi13-upgrade.test.ts` で確かめている。

移行の対象は、新しい agent が動き始めたときに実行中・回答待ちのタスク。そういうタスクは再開できないこともある: Claude のタスクはモデルを古い id で持っていて、新しい agent はそれを引けないので、回答するとモデルを呼ばずに `failed`（`model_error: no_model`）で終わる。下の手順で、そういうタスクが無い状態にしてから切り替える。

### 手順

1. **新しいタスクの受付を止める。** `rovo.config.json` の `vars.gateway` に `"TASK_INTAKE_FROZEN": "true"` を書き、`mise run deploy:config` のあと gateway を再デプロイする（[deploy.md](deploy.md) の 14）。`task_start` と `task_review` は `intake_frozen` を返すようになり、`task_answer`・`task_steer`・`task_cancel`・`task_status`・`task_result`・`task_wait`・`consult` は使えるまま。
2. **実行中のタスクが終わるのを待つ。** タスクの実行は最長 2 時間で止まる（`apps/gateway/src/tasks/task-do.ts` の `AGENT_DEADLINE_MS`）。回答待ちのタスクは最長 24 時間で `input_timeout` の終端になり（`INPUT_TIMEOUT_MS`）、gateway は agent にさらに 10 分の猶予を与えてから自分で終える（`INPUT_TIMEOUT_GRACE_MS`）。したがって、**最後の質問が出てから 24 時間 10 分**は待つ。早く終えるなら、残っているタスクを `task_cancel` する。
3. **終わっていないタスクが無いことを確かめる。** ダッシュボードのチームで、実行中・回答待ち・準備中のタスクが無いことを確かめる（終わっていないタスクは日付の範囲に関係なく並ぶ）。ダッシュボードに出るのは、見ている人が読めるリポジトリのタスクだけなので、rovo が扱うすべてのリポジトリを読める人が見たときだけ漏れが無い。そうでなければ、利用者それぞれに `task_list` で自分のタスクを確かめてもらう。索引は各タスクが更新するので数秒遅れることがある。デプロイの直前にもう一度確かめる。
4. **デプロイする。** デプロイの前に、`AGENT_MODELS` と `MODEL_EFFORTS` から `workers-ai/@cf/nvidia/nemotron-3-120b-a12b` を、`MODEL_EFFORTS` から Sonnet 5.5・Opus 5.5 の `off` を消す（下を参照）。そのあと、凍結したまま、いつもどおり `mise run deploy:all`（web → agent → gateway）でデプロイする。
5. **凍結したまま確かめる。** 凍結中は誰も新しいタスクを始められない。既定のモデルで `consult` を 1 回呼ぶ（OpenAI のモデルを使っているなら OpenAI のモデルでも 1 回）。新しいモデルの経路を通る。更新の前に終わったタスクの `task_result` を読む。
6. **凍結を解いてタスクを確かめる。** `vars.gateway` から `TASK_INTAKE_FROZEN` を消して（または `"false"` にして）`mise run deploy:config` のあと gateway を再デプロイする。そのあと既定のモデルで短いタスクを始め、完了することを確かめる。

agent のデプロイが成功して gateway のデプロイが失敗したときは、凍結したまま gateway を直してデプロイし直す。この更新では gateway と agent の間の RPC は変わっていないので、その間も前の gateway が新しい agent と動く。agent は戻さない。

### モデルの変更

- **`workers-ai/@cf/nvidia/nemotron-3-120b-a12b` を許可リストから外した。** pi-ai 1.7.0 でカタログから消えたため。`AGENT_MODELS` や `MODEL_EFFORTS` に残っていても、その項目は無視されてログに出る（`agent_models_ignored` / `model_efforts_ignored`）だけで、Worker の起動は失敗しない。`rovo.config.json` から消す。
- **Claude Sonnet 5.5 と Opus 5.5 は、思考レベル `off` を受け付けなくなった。** pi-ai 1.6.1 から、この 2 つは思考を止められないモデルになった。この 2 つに `task_start` の `effort: "off"` を渡すと `invalid_input`（message に使えるレベルが出る）になり、`MODEL_EFFORTS` の `off` の項目は無視されて既定のレベル（Sonnet は `high`、Opus は `medium`）に戻る（`off` より費用が増える）。Haiku 5.5 は `off` を受け付けるまま。
- **Gemma 4（`workers-ai/@cf/google/gemma-4-26b-a4b-it`）** は `off`・`minimal`・`low`・`medium`・`high` を受け付けるようになった。既定は `high` のまま。
- rovo のモデルの id は変わらない。内部では、agent が Claude のモデルをカタログのドット表記の id（例: `anthropic/claude-sonnet-5.5`）で `agents` に渡し、Claude と OpenAI の呼び出しは AI Gateway の universal endpoint ではなく AI バインディングの `run` を通るようになった。
