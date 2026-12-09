# Upgrading

Notes for operators who update a running rovo deployment. The general deploy guide is [deploy.md](deploy.md) (Japanese); a Japanese version of this page is [UPGRADING.ja.md](UPGRADING.ja.md).

## agents 0.35 and pi-durable 1.8 (dependency update)

This release moves the agent Worker from `agents` 0.28.1 to 0.35.0 and from `@earendil-works/pi-ai` / `pi-durable` 1.3.0 to 1.8.0 (the gateway and web Workers move to `agents` 0.35.0 too).

### The agent update cannot be undone

The first time the new agent opens the Pi state of a task that is still running, Pi migrates that Durable Object's SQLite tables (`pi_*`) from schema version 1 to version 3, and `agents` adds columns to its job table (`cf_agents_jobs`). The old agent cannot read the migrated tables. **Do not roll the agent Worker back** (`wrangler rollback` or the dashboard's Rollback) once the new version has served a running task. From the moment the agent is switched, the only way out of a problem is forward: fix it and deploy again.

The gateway and web Workers do not keep `agents` state (the gateway uses only the stateless MCP handler), so they can be rolled back like any other release.

### Finished tasks are not migrated

A task that already reached a final state (completed, failed, cancelled, budget exceeded) never loads Pi again: the agent keeps Pi out of a finished Durable Object. Its `pi_*` tables stay at version 1, and `task_result` and `task_wait` keep returning what they returned before. Leftover jobs of such a task (its deadline, its watchdog and Pi's wake-up) are removed without opening Pi. This is covered by `apps/agent/test/unit/agent-do-pi13-upgrade.test.ts`, which opens Durable Object state written by the previous versions.

What is migrated is a task that is running or waiting for an answer when the new agent starts. Such a task may also not resume: a Claude task stored its model under the old id, which the new agent cannot resolve, so answering it ends the task `failed` (`model_error: no_model`) without calling the model. The procedure below makes sure there is no such task.

### Procedure

1. **Freeze new tasks.** Set `"TASK_INTAKE_FROZEN": "true"` in `vars.gateway` of `rovo.config.json`, run `mise run deploy:config`, and redeploy the gateway (section 14 of [deploy.md](deploy.md)). `task_start` and `task_review` now return `intake_frozen`; `task_answer`, `task_steer`, `task_cancel`, `task_status`, `task_result`, `task_wait` and `consult` keep working.
2. **Wait until every unfinished state has run out.** This wait is the proof that no task is unfinished: after the freeze no task can start, and every state that is not final has a time limit in the code. A run stops after at most 2 hours (`AGENT_DEADLINE_MS`, `apps/gateway/src/tasks/task-do.ts:109`). The longest state is waiting for an answer: the agent ends it with `input_timeout` after 24 hours (`MAX_INPUT_WAIT_MS`, `apps/agent/src/agent-do.ts:407`; `INPUT_TIMEOUT_MS`, `apps/gateway/src/tasks/task-do.ts:119`), and the gateway gives the agent 10 more minutes before it ends the task itself (`INPUT_TIMEOUT_GRACE_MS`, `apps/gateway/src/tasks/task-do.ts:120`). So wait **24 hours 10 minutes after the freeze**, and longer if a task was answered or asked a new question during the wait: until 24 hours 10 minutes after the last question and 2 hours after the last run started.
3. **Check the task list as well (supporting check only).** On the dashboard's Team view, or with each user's `task_list`, check that no task is running, waiting for an answer or being set up. These counts do not prove that there is none: the dashboard shows only tasks in repositories the viewer can read, a task whose `repository_id` is not recorded (NULL) does not appear there, and the index is updated asynchronously by each task. The wait in step 2 is what counts.
   A task that is already final may still be finishing its own work: updating its PR (finalize), archiving, or resending a cancel to the agent. That is fine. Since the change that keeps Pi out of finished tasks (#196), a finished agent Durable Object never opens Pi's Harness, so this work does not migrate anything.
4. **Deploy with the freeze on.** First update `rovo.config.json`: replace `workers-ai/@cf/nvidia/nemotron-3-120b-a12b` if it is `models.default`, remove it from `models.list` and `models.efforts`, and remove any `off` entry for Sonnet 5.5 or Opus 5.5 from `models.efforts` (see "Model changes" below). Then deploy as usual with `mise run deploy:all` (web → agent → gateway), keeping `TASK_INTAKE_FROZEN` set.
5. **Smoke test under the freeze.** Run one `consult` with an Anthropic model and one with an OpenAI model (this goes through the new model path), and read the `task_result` of a task that finished before the update. If any of these fails, keep the freeze on and fix it forward: deploy a fix, do not roll the agent back.
6. **Lift the freeze.** Remove `TASK_INTAKE_FROZEN` from `vars.gateway` (or set it to `"false"`), run `mise run deploy:config`, and redeploy the gateway. Do not tell users yet that tasks are open again.
7. **Run one task yourself.** As the operator, start one new task and check that it runs its tools, passes verification, completes, opens its PR, and that `task_result` returns it. If it fails, you may put the freeze back right away (the freeze does not change any version, so it is safe), and ship the fix forward. A user's task that starts between steps 6 and 7 carries no migration risk: it is a new Durable Object, so a failure stays inside that one task.
8. **Tell users that tasks are open again**, once step 7 has passed.

If the agent deploy succeeded but the gateway deploy fails, keep the freeze on, fix the gateway and deploy it again. The RPC between the gateway and the agent did not change in this release, so the previous gateway keeps working with the new agent in the meantime. Do not roll the agent back.

### Model changes

- **`workers-ai/@cf/nvidia/nemotron-3-120b-a12b` is removed** from the allowlist: pi-ai 1.7.0 dropped it from its catalog. In `rovo.config.json` it can appear in three keys, which `mise run deploy:config` turns into the vars `AGENT_MODEL`, `AGENT_MODELS` and `MODEL_EFFORTS` (`scripts/deploy-config-lib.mjs:481`):
  - `models.list` and `models.efforts`: an entry for it is ignored and logged (`agent_models_ignored` / `model_efforts_ignored`); the Workers do not fail to start. Remove it.
  - `models.default`: **replace it with a model that is still allowed.** The default model is added to the usable models only when it is on the allowlist (`packages/models/src/index.ts:376`), and the gateway uses `AGENT_MODEL` when `model` is omitted (`apps/gateway/src/models.ts:149`). If the default stays nemotron, tasks without `model` ask for a model the agent no longer knows, and if no allowed model is left in `models.list`, `task_start` and `consult` cannot be used at all.

  For example, a deployment that used nemotron as its default:

  ```json
  "models": {
    "default": "workers-ai/@cf/openai/gpt-oss-120b",
    "list": ["workers-ai/@cf/openai/gpt-oss-120b", "workers-ai/@cf/qwen/qwen3.8-27b"],
    "efforts": { "workers-ai/@cf/openai/gpt-oss-120b": "low" }
  }
  ```
- **Claude Sonnet 5.5 and Opus 5.5 no longer accept the `off` thinking level.** In pi-ai 1.6.1 these models cannot turn thinking off. `task_start` with `effort: "off"` for them returns `invalid_input` (the message lists the usable levels), and an `off` entry for them in `MODEL_EFFORTS` is ignored, so they fall back to their default level (`high` for Sonnet, `medium` for Opus), which costs more than `off` did. Haiku 5.5 still accepts `off`.
- **Gemma 4 (`workers-ai/@cf/google/gemma-4-26b-a4b-it`)** now accepts `off`, `minimal`, `low`, `medium` and `high`. Its default stays `high`.
- The rovo model ids do not change. Internally, the agent now passes Claude models to `agents` under the catalog's dotted ids (for example `anthropic/claude-sonnet-5.5`), and Claude and OpenAI calls go through the AI binding's `run` instead of the AI Gateway universal endpoint.

<!-- smoke: verified after the pi-ai 1.8 upgrade -->
