/*
 * 開く検査（open.upgrade.test.ts）のための状態を、この木の版の AgentDO を台本で動かして書き出す。
 * scripts/state-upgrade.mjs が base の木で流すので、いまのツリーの open.upgrade.test.ts が読むのは、直前の版が書いたもの。
 * base にこの検査がまだ無いときは、test/upgrade/ を base に写すので、取り込むのは base にもある部品だけにする。
 */
import { afterEach, describe, expect, it } from "vitest";
import { clearAgentTestOverrides } from "../../src/agent/deps";
import {
  ask,
  call,
  clearAgentFixtures,
  type Fixture,
  makeSpec,
  newFixture,
  report,
  waitForPhase,
  waitForTerminal,
} from "../unit/support/agent-fixture";
import { dump, FORMAT, saveState, settled } from "./state";

afterEach(async () => {
  await clearAgentFixtures();
  clearAgentTestOverrides();
});

// 台本は agent-do-pi18-upgrade.test.ts の waitingScript / completedScript と同じ形
const WAITING_SCRIPT = [
  {
    thinking: { text: "inspect the repository first", signature: "sig-waiting-1" },
    ...call("write_note", { text: "x" }),
  },
  {
    thinking: { text: "need a decision from the client", signature: "sig-waiting-2" },
    ...ask("which database?", ["sqlite", "postgres"]),
  },
  { thinking: { text: "the client answered", signature: "sig-waiting-3" }, ...report() },
];
const COMPLETED_SCRIPT = [
  {
    thinking: { text: "plan the change", signature: "sig-completed-1" },
    ...call("write_note", { text: "x" }),
  },
  report("finished before the upgrade"),
];

/** 落ち着くのを待ってから、getEvents の応答と DO の中身を取る */
async function capture(fx: Fixture) {
  await settled(fx.stub);
  const events = await fx.stub.getEvents(0, 1000);
  expect(events.hasMore).toBe(false);
  const db = await dump(fx.stub);
  // 取っている間に状態が動いていない
  expect(await fx.stub.getEvents(0, 1000)).toEqual(events);
  return { db, events };
}

describe("状態を書き出す", () => {
  it("回答待ちと完了の DO を作って書き出す", async () => {
    const waiting = newFixture("upgrade-waiting", WAITING_SCRIPT);
    await waiting.stub.start(makeSpec(waiting.name));
    await waitForPhase(waiting, "input_required");
    const waited = await capture(waiting);
    const question = waited.events.events.find((e) => e.type === "question");
    const { question_id: questionId } = JSON.parse(question?.data ?? "{}") as {
      question_id?: string;
    };
    if (!questionId) throw new Error("質問のイベントがありません");

    const completed = newFixture("upgrade-completed", COMPLETED_SCRIPT);
    await completed.stub.start(makeSpec(completed.name));
    expect(await waitForTerminal(completed)).toBe("completed");
    const done = await capture(completed);
    const result = await completed.stub.getResult();

    await saveState({
      format: FORMAT,
      states: {
        waiting: {
          name: waiting.name,
          script: WAITING_SCRIPT,
          questionId,
          toolResults: waiting.modelCalls.toolResults.at(-1) ?? [],
          ...waited,
        },
        completed: { name: completed.name, script: COMPLETED_SCRIPT, result, ...done },
      },
    });
  });
});
