import {
  abortAllDurableObjects,
  env,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { Harness } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentTestOverrides } from "../../src/agent/deps";
import {
  allEvents,
  ask,
  call,
  clearAgentFixtures,
  type Fixture,
  makeSpec,
  newFixture,
  report,
  waitForPhase,
  waitForTerminal,
} from "./support/agent-fixture";
import { holdPhysicalAlarms, releasePhysicalAlarms } from "./support/hold-alarm";

/*
 * PR-0.5（ADR-02 の補足 2）の不変条件:
 * 「終端の AgentDO では、RPC・alarm・fetch のどの入口からも PiHarness の _open（Harness.open / openPiSessionStore）に届かない」。
 * 依存を上げたあとの Pi は、開いた DO の SQLite（pi_ の表）を戻せない形に移行する。終端の DO を移行の対象から外すため、
 * 今の版（pi-durable 1.3.0）で作った終端の DO を、再起動した新しいインスタンスで、各入口から最初に触って確かめる。
 *
 * 観測は 2 つ: Harness.open の呼び出し（Pi の Harness を開く口）と、SQLite への pi_ の表の文（openPiSessionStore が
 * 開くときに読み書きする）。どちらも 0 なら、Pi は開かれていない。
 */

/** observePi が差し替えた SqlStorage.prototype.exec を戻す（後始末） */
let restoreSqlExec: (() => void) | undefined;

afterEach(async () => {
  restoreSqlExec?.();
  restoreSqlExec = undefined;
  releasePhysicalAlarms();
  await clearAgentFixtures();
  clearAgentTestOverrides();
  vi.restoreAllMocks();
});

type Stub = Fixture["stub"];

/**
 * Harness.open と、pi_ の表への SQL を数える。**新しいインスタンスを構築する前**に入れる（構築時に開く回帰も見えるように）。
 * SQL は、同じ isolate の DO が共有する SqlStorage の prototype の exec を差し替えて見る。prototype は、まだ生きている
 * インスタンス（`via`。再起動の前の DO）から取る。観測の窓では、対象の DO のほかに動いている DO は無い。
 */
async function observePi(via: Stub): Promise<{ opens: () => number; piSql: () => string[] }> {
  const open = vi.spyOn(Harness, "open");
  const seen: string[] = [];
  await runInDurableObject(via, (_i, state) => {
    const proto = Object.getPrototypeOf(state.storage.sql) as {
      exec: (query: string, ...bindings: unknown[]) => unknown;
    };
    const original = Object.getOwnPropertyDescriptor(proto, "exec");
    const exec = proto.exec;
    Object.defineProperty(proto, "exec", {
      configurable: true,
      writable: true,
      value(this: unknown, query: string, ...bindings: unknown[]) {
        seen.push(query);
        return exec.call(this, query, ...bindings);
      },
    });
    restoreSqlExec = () => {
      if (original) Object.defineProperty(proto, "exec", original);
    };
  });
  return {
    opens: () => open.mock.calls.length,
    piSql: () => seen.filter((q) => /\bpi_/.test(q)),
  };
}

type Kind = "completed" | "cancelled" | "failed" | "budget_exceeded";
const KINDS: readonly Kind[] = ["completed", "cancelled", "failed", "budget_exceeded"];

/** 終端の種類ごとの spec（start の再送も同じ spec で送る）。予算超過は上限 $1・止める方針 */
const specFor = (name: string, kind: Kind) =>
  kind === "budget_exceeded"
    ? makeSpec(name, { budgetUsd: 1, budgetPolicy: "stop" })
    : makeSpec(name);

/** cancel を stopped:true になるまで再送する（TaskDO の停止確認と同じ） */
async function waitForCancelStopped(fx: Fixture): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!(await fx.stub.cancel()).stopped) {
    if (Date.now() > deadline) throw new Error("cancel did not stop");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** 今の版で終端まで進めたタスク（completed / cancelled / failed / budget_exceeded）。Pi の表は本物の 1.3.0 が作る。 */
async function terminalTask(name: string, kind: Kind): Promise<Fixture> {
  if (kind === "completed") {
    const fx = newFixture(name, [call("write_note", { text: "x" }), report()]);
    await fx.stub.start(specFor(name, kind));
    expect(await waitForTerminal(fx)).toBe("completed");
    return fx;
  }
  if (kind === "failed") {
    // report_completion を呼ばずに run が終わる（no_completion_report）
    const fx = newFixture(name, [call("write_note", { text: "x" }), { text: "報告せずに終える" }]);
    await fx.stub.start(specFor(name, kind));
    expect(await waitForTerminal(fx)).toBe("failed");
    return fx;
  }
  if (kind === "budget_exceeded") {
    // 1 回目の呼び出しで $2（入力 200 万トークン × $1/M）を使い、上限 $1 を超えて次の呼び出しの前に止まる
    const fx = newFixture(name, [
      { ...call("write_note", { text: "x" }), usage: { input: 2_000_000 } },
      report(),
    ]);
    await fx.stub.start(specFor(name, kind));
    expect(await waitForTerminal(fx)).toBe("budget_exceeded");
    return fx;
  }
  // 停止の意図を記録してから gate を外す（先に外すと、cancel が届く前に完了してしまう）
  const fx = newFixture(name, [call("write_note", { text: "x" }), call("gate"), report()], {
    cancelWaitMs: 200,
  });
  await fx.stub.start(makeSpec(name));
  await fx.gate.waitEntered();
  expect(await fx.stub.cancel()).toEqual({ stopped: false });
  fx.gate.release();
  await waitForCancelStopped(fx);
  expect(await waitForTerminal(fx)).toBe("cancelled");
  return fx;
}

/**
 * 1.3.0 の時代の終端の DO が持っていたジョブを戻す（この PR の前は、終端でも deadline・tick を消していなかった。
 * Pi の wake は Pi の capability が持つ）。tick と wake は期限を過ぎた状態、deadline は先の時刻。wake は PiHarness が積むのと
 * 同じ形（singleflight・recovery_loop）で、待機中に evict された形（running=1、hung の上限を過ぎた）も置く。
 * 再起動後の新しいインスタンス（Pi を載せていない）に生の SQL で置くので、置いた時点では何も動かない。物理の alarm は遠い先に
 * 置き、勝手に発火させない（alarm の入口は runDurableObjectAlarm で明示的に走らせる）。
 */
async function plantLegacyJobs(stub: Stub): Promise<void> {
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
      { running: 0, startedAt: null },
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

const jobRows = (stub: Stub) =>
  runInDurableObject(stub, (_i, state) =>
    [...state.storage.sql.exec("SELECT id, capability FROM cf_agents_jobs ORDER BY id")].map(
      (r) => `${r.capability}:${r.id}`,
    ),
  );

/** 終端の DO を作り、ジョブを戻し、再起動して観測を入れる。入口ごとに新しいインスタンスで最初の 1 回を確かめる。 */
async function restartedTerminal(name: string, kind: Kind) {
  const fx = await terminalTask(name, kind);
  const events = await allEvents(fx);
  const lastSeq = events[events.length - 1]?.seq ?? 0;
  // 観測は再起動の前に入れる。新しいインスタンスの構築（plantLegacyJobs の runInDurableObject）から見る
  const pi = await observePi(fx.stub);
  await abortAllDurableObjects();
  fx.stub = env.AGENT_DO.getByName(name);
  await plantLegacyJobs(fx.stub);
  return { fx, pi, lastSeq };
}

type Entry = {
  name: string;
  run: (fx: Fixture, ctx: { kind: Kind; lastSeq: number }) => Promise<void>;
};

const ENTRIES: Entry[] = [
  {
    name: "start",
    run: async (fx, { kind }) => {
      const r = await fx.stub.start(specFor(fx.name, kind));
      // 受理済みの再送は今までどおり（cancel 済みは tombstone で cancelled）
      if (kind === "cancelled") expect(r).toEqual({ status: "cancelled" });
      else expect(r).toMatchObject({ status: "accepted", phase: kind, alreadyAccepted: true });
    },
  },
  {
    name: "setGitCredential",
    run: async (fx) => {
      const r = await fx.stub.setGitCredential({
        token: "ghs_x",
        expiresAt: Date.now() + 3_600_000,
      });
      expect(r).toEqual({ ok: false });
    },
  },
  {
    name: "cancel",
    run: async (fx, { lastSeq }) => {
      // 終端の cancel は、Sandbox の停止の再試行と finalSeq の契約を保つ（abort はしない）
      const before = fx.sandbox.terminateCount;
      expect(await fx.stub.cancel()).toEqual({ stopped: true, finalSeq: lastSeq });
      expect(fx.sandbox.terminateCount).toBe(before + 1);
    },
  },
  {
    name: "getEvents",
    run: async (fx, { kind }) => {
      const page = await fx.stub.getEvents(0, 100);
      expect(page.phase).toBe(kind);
      expect(page.events.length).toBeGreaterThan(0);
    },
  },
  {
    name: "getResult",
    run: async (fx, { kind }) => {
      const r = await fx.stub.getResult();
      expect(r.status).toBe(kind);
    },
  },
  {
    name: "steer",
    run: async (fx) => {
      expect(await fx.stub.steer("s-1", "please")).toEqual({ ok: true, ignored: true });
    },
  },
  {
    name: "answer",
    run: async (fx) => {
      expect(await fx.stub.answer("q-1", "yes")).toEqual({ ok: true, ignored: true });
    },
  },
  {
    name: "getReview",
    run: async (fx) => {
      expect(await fx.stub.getReview()).toBeNull();
    },
  },
  {
    name: "fetch",
    run: async (fx) => {
      const res = await fx.stub.fetch("https://agent.invalid/anything");
      await res.body?.cancel();
    },
  },
  {
    name: "alarm（deadline・tick・Pi の wake）",
    run: async (fx) => {
      // 走らせる直前に、1.3.0 の時代のジョブが揃っている（空の DO の alarm で素通りしていない）
      expect(await jobRows(fx.stub)).toEqual([
        "host:deadline",
        "pi-harness:pi-wake:1",
        "pi-harness:pi-wake:2",
        "host:tick",
      ]);
      expect(await runDurableObjectAlarm(fx.stub)).toBe(true);
      // 自分の deadline・tick は起動時に消し、Pi の wake は Harness の代わりに載せた受け口（RetiredPiJobs）が Pi を開かずに消す
      // （agents 0.35.0 の driver は持ち主の居ないジョブを捨てずに残し、alarm で見直し続けるため）
      expect(await jobRows(fx.stub)).toEqual([]);
    },
  },
];

describe("終端の AgentDO は、どの入口からも Pi の Harness を開かない（PR-0.5 の不変条件）", () => {
  for (const kind of KINDS) {
    for (const entry of ENTRIES) {
      it(`${kind}: ${entry.name}`, async () => {
        const name = `term-${kind}-${entry.name.replace(/[^a-zA-Z]/g, "")}`;
        const { fx, pi, lastSeq } = await restartedTerminal(name, kind);
        await entry.run(fx, { kind, lastSeq });
        expect(pi.opens()).toBe(0);
        expect(pi.piSql()).toEqual([]);
      });
    }
  }

  it("start より先に cancel した DO（tombstone だけ）も、start・cancel・getEvents で開かない", async () => {
    const name = "term-tombstone";
    const fx = newFixture(name, []);
    expect(await fx.stub.cancel()).toEqual({ stopped: true, finalSeq: 0 });
    for (const touch of [
      async () => expect(await fx.stub.start(makeSpec(name))).toEqual({ status: "cancelled" }),
      async () => expect(await fx.stub.cancel()).toEqual({ stopped: true, finalSeq: 0 }),
      async () => expect((await fx.stub.getEvents(0, 10)).events).toEqual([]),
    ]) {
      // 観測は再起動の前に入れ、新しいインスタンスの構築から見る
      const pi = await observePi(fx.stub);
      await abortAllDurableObjects();
      fx.stub = env.AGENT_DO.getByName(name);
      await touch();
      expect(pi.opens()).toBe(0);
      expect(pi.piSql()).toEqual([]);
      restoreSqlExec?.();
      restoreSqlExec = undefined;
      vi.restoreAllMocks();
    }
  });

  it("対照: 終端でないタスクを再起動すると、最初の入口で Pi を開いて続きを進める（観測が効いている）", async () => {
    const name = "term-control";
    const fx = newFixture(name, [
      call("write_note", { text: "x" }),
      call("gate"),
      report("再開後"),
    ]);
    await fx.stub.start(makeSpec(name));
    await fx.gate.waitEntered();
    const pi = await observePi(fx.stub);
    await abortAllDurableObjects();
    fx.stub = env.AGENT_DO.getByName(name);
    expect((await fx.stub.getEvents(0, 1)).phase).toBe("running");
    expect(pi.opens()).toBeGreaterThan(0);
    expect(pi.piSql().length).toBeGreaterThan(0);
    fx.gate.release();
    expect(await waitForTerminal(fx)).toBe("completed");
  });

  it("終端の cancel は Sandbox の停止に失敗したら stopped:false で、再送で stopped:true と finalSeq を返す（Pi は開かない）", async () => {
    const { fx, pi, lastSeq } = await restartedTerminal("term-cancel-retry", "completed");
    fx.sandbox.terminateResults.push(false);
    expect(await fx.stub.cancel()).toEqual({ stopped: false });
    expect(await fx.stub.cancel()).toEqual({ stopped: true, finalSeq: lastSeq });
    expect(fx.sandbox.terminateCount).toBeGreaterThanOrEqual(2);
    // 終端の後にイベントは増えない
    expect((await fx.stub.getEvents(lastSeq, 10)).events).toEqual([]);
    expect(pi.opens()).toBe(0);
    expect(pi.piSql()).toEqual([]);
  });
});

describe("終端を確定するときに、自分の deadline・tick のジョブを消す", () => {
  /** 持ち主を問わず残っているジョブと、物理の alarm。終端の後は両方とも無い */
  const leftovers = (stub: Stub) =>
    runInDurableObject(stub, async (_i, state) => ({
      jobs: [...state.storage.sql.exec("SELECT capability, id FROM cf_agents_jobs")].map(
        (r) => `${r.capability}:${r.id}`,
      ),
      alarm: await state.storage.getAlarm(),
    }));

  const hostJobs = (stub: Stub) =>
    runInDurableObject(stub, (inst) =>
      (inst as unknown as { lifecycle: { jobs: { list(): { id: string }[] } } }).lifecycle.jobs
        .list()
        .map((j) => j.id)
        .sort(),
    );

  it("完了: 実行中は deadline と tick があり、completed の確定のあとは無い", async () => {
    const fx = newFixture("term-jobs-done", [
      call("write_note", { text: "x" }),
      call("gate"),
      report(),
    ]);
    await fx.stub.start(makeSpec("term-jobs-done"));
    await fx.gate.waitEntered();
    expect(await hostJobs(fx.stub)).toEqual(["deadline", "tick"]);
    fx.gate.release();
    expect(await waitForTerminal(fx)).toBe("completed");
    await expect
      .poll(() => leftovers(fx.stub), { timeout: 3_000 })
      .toEqual({ jobs: [], alarm: null });
  });

  it("cancel: 実行中の cancel で cancelled を確定したあとは無い", async () => {
    const fx = newFixture(
      "term-jobs-cancel",
      [call("write_note", { text: "x" }), call("gate"), report()],
      { cancelWaitMs: 200 },
    );
    await fx.stub.start(makeSpec("term-jobs-cancel"));
    await fx.gate.waitEntered();
    expect(await fx.stub.cancel()).toEqual({ stopped: false });
    fx.gate.release();
    await waitForCancelStopped(fx);
    expect(await waitForTerminal(fx)).toBe("cancelled");
    await expect
      .poll(() => leftovers(fx.stub), { timeout: 3_000 })
      .toEqual({ jobs: [], alarm: null });
  });

  it("回答待ち（input_timeout のジョブ）の cancel のあとも無い", async () => {
    const fx = newFixture("term-jobs-ask", [ask("which?"), report()]);
    await fx.stub.start(makeSpec("term-jobs-ask"));
    await waitForPhase(fx, "input_required");
    expect(await hostJobs(fx.stub)).toEqual(["deadline", "tick"]);
    expect((await fx.stub.cancel()).stopped).toBe(true);
    expect(await waitForTerminal(fx)).toBe("cancelled");
    await expect
      .poll(() => leftovers(fx.stub), { timeout: 3_000 })
      .toEqual({ jobs: [], alarm: null });
  });
});
