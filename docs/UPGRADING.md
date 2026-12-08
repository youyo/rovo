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
2. **Wait for running tasks to finish.** A task stops after at most 2 hours of run time (`AGENT_DEADLINE_MS` in `apps/gateway/src/tasks/task-do.ts`). A task waiting for an answer ends with `input_timeout` after at most 24 hours (`INPUT_TIMEOUT_MS`), and the gateway gives the agent 10 more minutes before it ends the task itself (`INPUT_TIMEOUT_GRACE_MS`). So wait at least **24 hours 10 minutes after the last question was asked**. To finish sooner, `task_cancel` the remaining tasks.
3. **Confirm that no task is unfinished.** On the dashboard's Team view, check that no task is running, waiting for an answer or being set up (unfinished tasks are listed whatever the date range). The dashboard shows only tasks in repositories the viewer can access, so it is complete only if you can access every repository rovo works on. Otherwise, ask each user to check their own tasks with `task_list`. Check again just before the deploy: the index is updated by each task and can lag by a few seconds.
4. **Deploy.** Before deploying, remove `workers-ai/@cf/nvidia/nemotron-3-120b-a12b` from `AGENT_MODELS` and `MODEL_EFFORTS` if you use it, and any `off` entry for Sonnet 5.5 or Opus 5.5 from `MODEL_EFFORTS` (see below). Then deploy as usual with `mise run deploy:all` (web → agent → gateway), keeping the freeze on.
5. **Check what works under the freeze.** New tasks cannot start yet, for anyone. Run one `consult` with the default model (and one with an OpenAI model if you use them): this goes through the new model path. Read the `task_result` of a task that finished before the update.
6. **Lift the freeze and check a task.** Remove `TASK_INTAKE_FROZEN` from `vars.gateway` (or set it to `"false"`), run `mise run deploy:config`, and redeploy the gateway. Then start a short task with the default model and check that it completes.

If the agent deploy succeeded but the gateway deploy fails, keep the freeze on, fix the gateway and deploy it again. The RPC between the gateway and the agent did not change in this release, so the previous gateway keeps working with the new agent in the meantime. Do not roll the agent back.

### Model changes

- **`workers-ai/@cf/nvidia/nemotron-3-120b-a12b` is removed** from the allowlist: pi-ai 1.7.0 dropped it from its catalog. If it is still listed in `AGENT_MODELS` or `MODEL_EFFORTS`, the entry is ignored and logged (`agent_models_ignored` / `model_efforts_ignored`); the Workers do not fail to start. Remove it from `rovo.config.json`.
- **Claude Sonnet 5.5 and Opus 5.5 no longer accept the `off` thinking level.** In pi-ai 1.6.1 these models cannot turn thinking off. `task_start` with `effort: "off"` for them returns `invalid_input` (the message lists the usable levels), and an `off` entry for them in `MODEL_EFFORTS` is ignored, so they fall back to their default level (`high` for Sonnet, `medium` for Opus), which costs more than `off` did. Haiku 5.5 still accepts `off`.
- **Gemma 4 (`workers-ai/@cf/google/gemma-4-26b-a4b-it`)** now accepts `off`, `minimal`, `low`, `medium` and `high`. Its default stays `high`.
- The rovo model ids do not change. Internally, the agent now passes Claude models to `agents` under the catalog's dotted ids (for example `anthropic/claude-sonnet-5.5`), and Claude and OpenAI calls go through the AI binding's `run` instead of the AI Gateway universal endpoint.
