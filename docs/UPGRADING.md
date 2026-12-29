# Upgrading

Notes for operators who update a running rovo deployment. The general deploy guide is [deploy.md](deploy.md) (Japanese); a Japanese version of this page is [UPGRADING.ja.md](UPGRADING.ja.md).

## agents 0.38 and pi-durable 1.11 (dependency update)

This release moves the agent Worker from `agents` 0.37.1 to 0.38.1 and from `@earendil-works/pi-ai` / `pi-durable` (and the chord and pi-schema packages) 1.10.0 to 1.11.0. The gateway and web Workers move to `agents` 0.38.1 too. pi-ai 1.11.0's gateway catalog lists `openai/gpt-6.3-astra` (decision 07), so the patch that added it is removed (`patches/` and the `patchedDependencies` entry are gone). pi-ai 1.12.0 is not used yet: `agents` 0.38.1 expects `~1.11.0`, and 1.12.0 was published on 2026-12-25, which is inside the 3-day `minimumReleaseAge`.

The state upgrade check (`mise run test:guards:upgrade`) opens the pending-answer and completed agent states written by the previous release with this one.

## agents 0.37 and pi-durable 1.10 (dependency update)

This release moves the agent Worker from `agents` 0.36.0 to 0.37.1 and from `@earendil-works/pi-ai` / `pi-durable` (and the chord and pi-schema packages) 1.9.1 to 1.10.0. The gateway and web Workers move to `agents` 0.37.1 too. The patch that adds `openai/gpt-6.3-astra` to the gateway catalog (decision 07) is rebuilt for 1.10.0, because pi-ai 1.10.0's gateway catalog still does not list that model (`patches/README.md`).

There is no SQLite table migration in this release: pi-durable's SQLite migration stays at schema version 3, the same as in 1.8 and 1.9. If you are updating from a version older than 1.9.1, Pi 1.9 also moves `pi.live` to v4 (see "The agent update cannot be undone" below). If you are updating from a version older than 1.8.0, read "Upgrading from before 1.8.0" at the end of this page as well.

### The agent update cannot be undone

Pi 1.10 runs tool calls (the `pi.tool` document) at a newer version (v5). A tool call that started on Pi 1.10 and is still running when you roll back to Pi 1.9 stays blocked. If you are updating from before 1.9.1, Pi 1.9 also stores each conversation's live status (the `pi.live` document) in a newer format (v4), and Pi 1.8 cannot read it. Both are the behavior that the `agents` Pi harness documentation (`docs/harnesses/pi.md`) describes. Once the new agent has advanced even one running task, the old agent cannot handle what that task left behind. **Do not roll the agent Worker back** (`wrangler rollback` or the dashboard's Rollback) after the new version has advanced a running task. From that moment, the only way out of a problem is forward: fix it and deploy again.

The gateway and web Workers do not keep `agents` state (the gateway uses only the stateless MCP handler), so they can be rolled back like any other release. The RPC between the gateway and the agent did not change in this release.

### Finished tasks are not migrated

A task that already reached a final state (completed, failed, cancelled, budget exceeded) returns its result without opening Pi's Harness: the agent keeps Pi out of a finished Durable Object. Nothing is written in the new format for it, so reading `task_result` or `task_wait` on a finished task does not trigger any migration and returns what it returned before. Leftover jobs of such a task (its deadline, its watchdog and Pi's wake-up) are removed without opening Pi. This is covered by `apps/agent/test/unit/agent-do-pi18-upgrade.test.ts` and `apps/agent/test/unit/agent-do-pi13-upgrade.test.ts`, which open Durable Object state written by the previous versions.

What the new agent does touch is a task that is running or waiting for an answer when it starts. The procedure below makes sure there is no such task before the switch, so the first task the new agent advances is your own smoke test.

### Procedure

1. **Freeze new tasks.** Set `"TASK_INTAKE_FROZEN": "true"` in `vars.gateway` of `rovo.config.json`, run `mise run deploy:config`, and redeploy the gateway (section 14 of [deploy.md](deploy.md)). `task_start` and `task_review` now return `intake_frozen`; `task_answer`, `task_steer`, `task_cancel`, `task_status`, `task_result`, `task_wait` and `consult` keep working.
2. **Wait until every unfinished state has run out.** This wait is the proof that no task is unfinished: after the freeze no task can start, and every state that is not final has a time limit in the code. A run stops after at most 2 hours (`AGENT_DEADLINE_MS`, `apps/gateway/src/tasks/task-do.ts:109`). The longest state is waiting for an answer: the agent ends it with `input_timeout` after 24 hours (`MAX_INPUT_WAIT_MS`, `apps/agent/src/agent-do.ts:407`; `INPUT_TIMEOUT_MS`, `apps/gateway/src/tasks/task-do.ts:119`), and the gateway gives the agent 10 more minutes before it ends the task itself (`INPUT_TIMEOUT_GRACE_MS`, `apps/gateway/src/tasks/task-do.ts:120`). So wait **24 hours 10 minutes after the freeze**, and longer if a task was answered or asked a new question during the wait: until 24 hours 10 minutes after the last question and 2 hours after the last run started.
3. **Check the task list as well (supporting check only).** On the dashboard's Team view, or with each user's `task_list`, check that no task is running, waiting for an answer or being set up. These counts do not prove that there is none: the dashboard shows only tasks in repositories the viewer can read, a task whose `repository_id` is not recorded (NULL) does not appear there, and the index is updated asynchronously by each task. The wait in step 2 is what counts.
   A task that is already final may still be finishing its own work: updating its PR (finalize), archiving, or resending a cancel to the agent. That is fine. Since the change that keeps Pi out of finished tasks (#196), a finished agent Durable Object never opens Pi's Harness, so this work does not write anything in the new format.
4. **Deploy with the freeze on.** Deploy as usual with `mise run deploy:all` (web → agent → gateway), keeping `TASK_INTAKE_FROZEN` set. This release needs no change to `rovo.config.json` unless you are also updating from before 1.8.0 (see the last section).
5. **Smoke test under the freeze.** Run one `consult` with an Anthropic model and one with a Gemini model, and read the `task_result` of a task that finished before the update. If you have set an OpenAI key, also run one `consult` with an OpenAI model (it depends on the key and the account balance, so skip it if OpenAI is not configured). If any of these fails, keep the freeze on and fix it forward: deploy a fix, do not roll the agent back.
6. **Lift the freeze.** Remove `TASK_INTAKE_FROZEN` from `vars.gateway` (or set it to `"false"`), run `mise run deploy:config`, and redeploy the gateway. Do not tell users yet that tasks are open again.
7. **Run one task yourself.** As the operator, start one new task and check that it runs its tools, passes verification, completes, opens its PR, and that `task_result` returns it. If it fails, you may put the freeze back right away (the freeze does not change any version, so it is safe), and ship the fix forward. A user's task that starts between steps 6 and 7 is a new Durable Object, so a failure stays inside that one task. Remember that from the first task the new agent runs, the agent can no longer be rolled back.
8. **Tell users that tasks are open again**, once step 7 has passed.

If the agent deploy succeeded but the gateway deploy fails, keep the freeze on, fix the gateway and deploy it again. The RPC between the gateway and the agent did not change in this release, so the previous gateway keeps working with the new agent in the meantime. Do not roll the agent back.

## Upgrading from before 1.8.0

If your deployment is still on `agents` 0.28.1 and pi-ai / pi-durable 1.3.0 (the 1.8.0 update was not applied), going straight to this release also includes the following. Do the `rovo.config.json` changes in step 4 of the procedure above, before the deploy.

### SQLite migration (1.3 to 1.8)

The first time the new agent opens the Pi state of a task that is still running, Pi migrates that Durable Object's SQLite tables (`pi_*`) from schema version 1 to version 3, and `agents` adds columns to its job table (`cf_agents_jobs`). The old agent cannot read the migrated tables, which is one more reason not to roll the agent back. Finished tasks keep their `pi_*` tables at version 1.

A running task may also not resume after this jump: a Claude task stored its model under the old id, which the new agent cannot resolve, so answering it ends the task `failed` (`model_error: no_model`) without calling the model. The freeze and the wait in the procedure make sure there is no such task.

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
- **Claude Sonnet 5.5 and Opus 5.5 no longer accept the `off` thinking level.** In pi-ai 1.6.1 these models cannot turn thinking off. `task_start` with `effort: "off"` for them returns `invalid_input` (the message lists the usable levels), and an `off` entry for them in `MODEL_EFFORTS` is ignored, so they fall back to their default level (`high` for Sonnet, `medium` for Opus), which costs more than `off` did. Haiku 5.5 still accepts `off`. Remove any `off` entry for Sonnet 5.5 or Opus 5.5 from `models.efforts`.
- **Gemma 4 (`workers-ai/@cf/google/gemma-4-26b-a4b-it`)** now accepts `off`, `minimal`, `low`, `medium` and `high`. Its default stays `high`.
- The rovo model ids do not change. Internally, the agent now passes Claude models to `agents` under the catalog's dotted ids (for example `anthropic/claude-sonnet-5.5`), and Claude and OpenAI calls go through the AI binding's `run` instead of the AI Gateway universal endpoint.
