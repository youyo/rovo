/*
 * 直前の版が作った DO の状態を、いまの版で開いて続ける（依存の更新を人が見ずに入れるための検査）。
 * 状態は write.upgrade.test.ts が base の版で作る。比べる相手は毎回変わるので、期待値に版の番号（文書の版など）は書かない。
 * base の getResult / getEvents の内容は、そのまま残っていること（フィールドが増えるのはよい。消失と変化は落とす）。
 */
import {
  abortAllDurableObjects,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { Harness } from "@earendil-works/pi-durable";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  clearAgentTestOverrides,
  getAgentTestOverrides,
  setAgentTestOverrides,
} from "../../src/agent/deps";
import type { EventsPage } from "../../src/agent/types";
import {
  clearAgentFixtures,
  type Fixture,
  newFixture,
  waitForTerminal,
} from "../unit/support/agent-fixture";
import { holdPhysicalAlarms, releasePhysicalAlarms } from "../unit/support/hold-alarm";
import { type DbDump, dump, loadState, restore, type StateFile } from "./state";

let file: StateFile;
beforeAll(async () => {
  file = await loadState();
});

afterEach(async () => {
  releasePhysicalAlarms();
  await clearAgentFixtures();
  clearAgentTestOverrides();
  vi.restoreAllMocks();
});

/** base の版の DO を作る: 同じ名前の DO の中身を置き換え、戻ったことを確かめてから再起動する。Harness.open の回数を返す */
async function restored(fx: Fixture, db: DbDump): Promise<() => number> {
  await restore(fx.stub, db);
  // 戻した中身が書き出しと 1 バイトも違わない（置き換えの検査）
  expect(await dump(fx.stub)).toEqual(db);
  const open = vi.spyOn(Harness, "open");
  await abortAllDurableObjects();
  fx.stub = env.AGENT_DO.getByName(fx.name);
  return () => open.mock.calls.length;
}

/** イベントの data（JSON の文字列）を開いて比べる。data の中のフィールドが増えるのも許すため */
const opened = (page: EventsPage) => ({
  ...page,
  events: page.events.map((e) => ({ ...e, data: JSON.parse(e.data) as unknown })),
});

describe("直前の版の回答待ちの DO を、いまの版で回答して続ける", () => {
  it("回答で再開して完了する。モデル呼び出しは 1 回で、前の応答と道具の結果が残り、回答が渡る", async () => {
    const { name, script, questionId, toolResults, db, events } = file.states.waiting;
    // 前の版で済んだ 2 つの応答（署名つきの思考 + 道具）。3 つ目がいまの版で返る
    const prior = script.slice(0, -1);
    expect(prior.map((s) => typeof s.thinking?.signature)).toEqual(["string", "string"]);
    // 質問の前の道具（write_note）の結果がある
    expect(toolResults.length).toBeGreaterThan(0);

    const fx = newFixture(name, script);
    const base = getAgentTestOverrides(env as never, fx.name);
    // モデル呼び出しごとの、transcript の前の応答の中身
    const responses: unknown[] = [];
    setAgentTestOverrides(fx.name, {
      ...base,
      onModelCall: (ctx) => {
        base.onModelCall?.(ctx);
        responses.push(
          (ctx?.assistantMessages ?? []).map((m) =>
            m.content.map((c) => {
              if (c.type === "thinking") {
                return { type: c.type, thinking: c.thinking, signature: c.thinkingSignature };
              }
              if (c.type === "toolCall") {
                return { type: c.type, name: c.name, arguments: c.arguments };
              }
              return { type: c.type };
            }),
          ),
        );
      },
    });
    const opens = await restored(fx, db);

    const answered = await fx.stub.answer(questionId, "sqlite");
    expect(answered).toMatchObject({ ok: true });
    expect(answered.ignored).toBeUndefined();
    expect(await waitForTerminal(fx)).toBe("completed");
    expect((await fx.stub.getResult()).status).toBe("completed");
    // 下の終端の検査の「0 回」が空振りでないことも、ここで分かる
    expect(opens()).toBeGreaterThan(0);

    // 再開後のモデル呼び出しは 1 回。前の応答は、思考の本文と署名・道具の名前と引数まで台本のまま
    expect(responses).toEqual([
      prior.map((s) => [
        { type: "thinking", thinking: s.thinking?.text, signature: s.thinking?.signature },
        { type: "toolCall", name: s.toolCall?.name, arguments: s.toolCall?.arguments },
      ]),
    ]);
    // 道具の結果は応答ごとに 1 つ。質問の前の分は、書いた版で渡っていたものと同じ
    expect(fx.modelCalls.toolResults[0]).toHaveLength(prior.length);
    expect(fx.modelCalls.toolResults[0]?.slice(0, toolResults.length)).toEqual(toolResults);
    expect(fx.modelCalls.userTexts[0]?.join("\n")).toContain("sqlite");
    // 前の版のイベントは、先頭にそのまま残る
    const after = await fx.stub.getEvents(0, 1000);
    expect(opened(after).events.slice(0, events.events.length)).toMatchObject(
      opened(events).events,
    );
  });
});

/** 終端の DO が持ちうるジョブを置き、物理の alarm は先の時刻にする（agent-do-pi18-upgrade.test.ts と同じ形） */
async function plantJobs(stub: Fixture["stub"]): Promise<void> {
  await runInDurableObject(stub, async (_i, state) => {
    const now = Date.now();
    const put = (
      id: string,
      capability: string,
      fn: string,
      time: number,
      payload: unknown,
      wake?: { running: number; startedAt: number | null },
    ) =>
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO cf_agents_jobs (id, capability, fn, time, payload, singleflight, recovery_loop, running, execution_started_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        capability,
        fn,
        time,
        payload === null ? null : JSON.stringify(payload),
        wake ? 1 : 0,
        wake ? 1 : 0,
        wake?.running ?? 0,
        wake?.startedAt ?? null,
      );
    put("deadline", "host", "deadline", now + 3_600_000, null);
    put("tick", "host", "tick", now - 1_000, null);
    put(
      "pi-wake:1",
      "pi-harness",
      "wake",
      now - 1_000,
      { session: "1" },
      {
        running: 0,
        startedAt: null,
      },
    );
    put(
      "pi-wake:2",
      "pi-harness",
      "wake",
      now - 120_000,
      { session: "2" },
      {
        running: 1,
        startedAt: now - 120_000,
      },
    );
    // 起動すると過ぎたジョブのために「今 + 1ms」へ張り直されるので、張り直しも遠い先に留める
    holdPhysicalAlarms(state.storage);
    await state.storage.setAlarm(now + 3_600_000);
  });
}

const jobRows = (stub: Fixture["stub"]) =>
  runInDurableObject(stub, (_i, state) =>
    [...state.storage.sql.exec("SELECT id, capability FROM cf_agents_jobs ORDER BY id")].map(
      (r) => `${r.capability}:${r.id}`,
    ),
  );

type Entry = { name: string; run: (fx: Fixture) => Promise<void> };
const completed = () => file.states.completed;

/** task_result（getResult）・task_status / task_wait（getEvents）・task_cancel（cancel）・先の期限の alarm */
const ENTRIES: Entry[] = [
  {
    name: "getResult",
    run: async (fx) => {
      expect(await fx.stub.getResult()).toMatchObject(completed().result);
    },
  },
  {
    name: "getEvents",
    run: async (fx) => {
      const page = await fx.stub.getEvents(0, 1000);
      expect(opened(page)).toMatchObject(opened(completed().events));
    },
  },
  {
    name: "cancel",
    run: async (fx) => {
      const finalSeq = completed().events.events.at(-1)?.seq;
      expect(await fx.stub.cancel()).toMatchObject({ stopped: true, finalSeq });
    },
  },
  {
    name: "alarm",
    run: async (fx) => {
      // 走らせる直前まで Pi の wake が残っていて、ここで走らせた alarm が消す
      expect(await jobRows(fx.stub)).toEqual(
        expect.arrayContaining(["pi-harness:pi-wake:1", "pi-harness:pi-wake:2"]),
      );
      expect(await runDurableObjectAlarm(fx.stub)).toBe(true);
      expect(await jobRows(fx.stub)).toEqual([]);
    },
  },
];

describe("直前の版の完了した DO を、いまの版で開く", () => {
  for (const entry of ENTRIES) {
    it(`最初の入口が ${entry.name}: 前の版と同じ結果を返し、Pi を開かない`, async () => {
      const { name, script, db } = completed();
      const fx = newFixture(name, script);
      const opens = await restored(fx, db);
      await plantJobs(fx.stub);
      await entry.run(fx);
      for (const other of ENTRIES) if (other !== entry) await other.run(fx);
      expect(opens()).toBe(0);
    });
  }
});
