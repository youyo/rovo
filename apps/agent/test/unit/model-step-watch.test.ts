import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  createProvider,
  type Model,
  type Provider,
} from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ModelStepRequest, runModelStep } from "../../src/model-step";

// consult の 1 歩の見張り（ADR-08）。進み = pi-ai のストリームのイベント 1 つ（種類を問わない）。
// 最初のイベントまでは全体の期限だけ、最初のイベントのあと間が idleMs あいたら止める。止めるときは provider に渡した
// signal を abort する（上流も止める）。偽の時計で確かめる。

const MODEL = {
  id: "fake-1",
  name: "fake",
  api: "fake",
  provider: "fake",
  baseUrl: "http://fake.invalid",
  input: ["text"],
  cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1.25 },
  reasoning: false,
  contextWindow: 100_000,
  maxTokens: 4096,
} as unknown as Model<Api>;

const PRICE = {
  inputPerMTok: 1,
  outputPerMTok: 1,
  cacheReadPerMTok: 0.1,
  cacheWritePerMTok: 1.25,
  tiers: [],
};

function message(
  over: Partial<AssistantMessage> = {},
  usage: { input?: number; output?: number } = {},
): AssistantMessage {
  const input = usage.input ?? 0;
  const output = usage.output ?? 0;
  return {
    role: "assistant",
    content: [{ type: "text", text: "answer" }],
    api: "fake",
    provider: "fake",
    model: "fake-1",
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 0,
    ...over,
  };
}

/** テストがイベントを手で流す provider。呼ばれたときの signal とストリームを返す */
function manualProvider() {
  const seen: { signal?: AbortSignal; out?: AssistantMessageEventStream } = {};
  const stream = (_m: unknown, _c: unknown, options?: { signal?: AbortSignal }) => {
    const out = createAssistantMessageEventStream();
    seen.signal = options?.signal;
    seen.out = out;
    return out;
  };
  const provider: Provider = createProvider({
    id: "fake",
    name: "fake",
    auth: { apiKey: { name: "none", resolve: async () => ({ auth: { apiKey: "unused" } }) } },
    models: [],
    api: { stream, streamSimple: stream } as never,
  });
  const partial = message({ content: [] });
  return {
    provider,
    seen,
    /** 進み（delta のイベント）を 1 つ流す */
    tick() {
      seen.out?.push({ type: "start", partial });
    },
    finish(m: AssistantMessage = message()) {
      seen.out?.push({ type: "done", reason: "stop", message: m });
      seen.out?.end(m);
    },
    fail(m: AssistantMessage) {
      seen.out?.push({ type: "error", reason: "aborted", error: m });
      seen.out?.end(m);
    },
  };
}

function request(provider: Provider, over: Partial<ModelStepRequest> = {}): ModelStepRequest {
  return {
    provider,
    model: MODEL,
    price: PRICE,
    messages: [{ role: "user", content: "q" }],
    maxTokens: 1000,
    metadata: {},
    now: 0,
    ...over,
  };
}

/** guardProvider の中の非同期（guard の await）を進め、上流のストリームができるまで待つ */
async function started(p: ReturnType<typeof manualProvider>) {
  for (let i = 0; i < 20 && p.seen.out === undefined; i++) await vi.advanceTimersByTimeAsync(0);
  if (p.seen.out === undefined) throw new Error("the provider was not called");
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("runModelStep の見張り（watch。consult だけが使う）", () => {
  it("進み続けていれば、120 秒を超える歩でも成功する", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 120_000 } }));
    await started(p);
    // 60 秒ごとに進みがあり、合計 300 秒かかる
    for (let i = 0; i < 5; i++) {
      p.tick();
      await vi.advanceTimersByTimeAsync(60_000);
    }
    p.finish(message({}, { input: 10, output: 20 }));
    const out = await done;
    expect(out.kind).toBe("ok");
    expect(p.seen.signal?.aborted).toBe(false);
    if (out.kind !== "ok") throw new Error("not ok");
    expect(out.timing).toEqual({ firstEventMs: 0, maxGapMs: 60_000 });
  });

  it("最初のイベントまでは idle で止めない（全体の期限だけ）", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 120_000 } }));
    await started(p);
    // 最初のイベントまで 200 秒黙っている
    await vi.advanceTimersByTimeAsync(200_000);
    expect(p.seen.signal?.aborted).toBe(false);
    p.tick();
    p.finish();
    const out = await done;
    expect(out.kind).toBe("ok");
    if (out.kind !== "ok") throw new Error("not ok");
    expect(out.timing?.firstEventMs).toBe(200_000);
  });

  it("最初のイベントのあと進みが idleMs 止まると、provider に渡した signal を abort し、stopped: idle で返す", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 120_000, graceMs: 1_000 } }));
    await started(p);
    expect(p.seen.signal).toBeDefined();
    p.tick();
    await vi.advanceTimersByTimeAsync(119_999);
    expect(p.seen.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(p.seen.signal?.aborted).toBe(true);
    // provider は abort を無視して何も返さない: grace の後に自分で返る
    await vi.advanceTimersByTimeAsync(1_000);
    const out = await done;
    expect(out).toMatchObject({ kind: "error", stopped: "idle", stopReason: "aborted" });
    // 止めたときの最後の沈黙も、イベントの間の最大値に入れる（idle の値の見直しに使う）
    if (out.kind !== "error") throw new Error("not error");
    expect(out.timing).toEqual({ firstEventMs: 0, maxGapMs: 120_000 });
  });

  it("期限（deadlineMs）でも signal を abort し、期限 + grace までに stopped: deadline で返る（イベントが来ていなくても）", async () => {
    const p = manualProvider();
    let settled = false;
    const done = runModelStep(
      request(p.provider, { watch: { idleMs: 120_000, deadlineMs: 30_000, graceMs: 500 } }),
    ).then((o) => {
      settled = true;
      return o;
    });
    await started(p);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(p.seen.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(settled).toBe(true);
    expect(await done).toMatchObject({ kind: "error", stopped: "deadline" });
  });

  it("止めた歩は、部分の usage が返っても stopped を付けて返す（精算は呼び出し側が予約額で行う）", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 1_000, graceMs: 1_000 } }));
    await started(p);
    p.tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.seen.signal?.aborted).toBe(true);
    // abort を受けて、上流が「中断」と部分の usage を返す
    p.fail(message({ stopReason: "aborted", content: [] }, { input: 500, output: 3 }));
    const out = await done;
    expect(out).toMatchObject({ kind: "error", stopped: "idle", reported: true });
  });

  it("止めたのと同時に答えが届いたら、届いた答えを使う（捨てない）", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 1_000, graceMs: 1_000 } }));
    await started(p);
    p.tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.seen.signal?.aborted).toBe(true);
    // abort の直後に、完成した答えが届く
    p.finish(
      message({ content: [{ type: "text", text: "late answer" }] }, { input: 5, output: 7 }),
    );
    const out = await done;
    // 答えは使うが、自分で止めた歩なので stopped を付ける（精算は呼び出し側が予約額・見積もりで行う。ADR-08 結論 3）
    expect(out).toMatchObject({ kind: "ok", text: "late answer", stopped: "idle" });
  });

  it("止めたあとに届いたのが道具の呼び出し（toolUse）で完成した応答なら、答えとみなさず止めた歩の失敗にする", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 1_000, graceMs: 1_000 } }));
    await started(p);
    p.tick();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(p.seen.signal?.aborted).toBe(true);
    p.finish(
      message({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "c1", name: "web_search", arguments: { query: "q" } }],
      }),
    );
    expect(await done).toMatchObject({ kind: "error", stopped: "idle" });
  });

  it("結果の解決が最後のイベントより先に来ても、完了までの間隔を maxGapMs に含める", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { watch: { idleMs: 120_000 } }));
    await started(p);
    p.tick();
    await vi.advanceTimersByTimeAsync(50_000);
    // done のイベントを流さずに結果だけ確定する（最後のイベントがイテレーターに読まれる前に解決する形）
    p.seen.out?.end(message());
    const out = await done;
    if (out.kind !== "ok") throw new Error("not ok");
    expect(out.timing).toEqual({ firstEventMs: 0, maxGapMs: 50_000 });
  });

  it("watch が無ければ signal を渡さない（タスクのレビューの経路は今までどおり）", async () => {
    const p = manualProvider();
    const done = runModelStep(request(p.provider, { timeoutMs: 120_000 }));
    await started(p);
    expect(p.seen.signal).toBeUndefined();
    p.tick();
    p.finish();
    const out = await done;
    expect(out.kind).toBe("ok");
    expect(out).not.toHaveProperty("timing");
  });
});
