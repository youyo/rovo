import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearAgentTestOverrides, setAgentTestOverrides } from "../../src/agent/deps";
import type { ConsultRequest, ConsultResult } from "../../src/agent/types";
import { consultStepStopTimes, consultStepWatchTimes } from "../../src/agent-do";

afterEach(() => clearAgentTestOverrides());

// vitest.config.ts の AGENT_MODELS: sonnet（既定）・haiku・gpt-6-sol。test 環境のモデルは台本付き fake
// （単価は TEST_MODEL_PRICES: 入出力 $1/100万、cacheRead $0.1、cacheWrite $1.25）。

let seq = 0;
/** consult-<26 桁の Crockford base32>（数字だけで足りる） */
function newName(): string {
  return `consult-${String(++seq).padStart(26, "0")}`;
}

type Observed = {
  userTexts: string[][];
  maxTokens: (number | undefined)[];
  metadata: (Record<string, unknown> | undefined)[];
  systemTexts: (string | undefined)[];
  reasoning: (string | undefined)[];
};

function setup(over: Partial<ConsultRequest> = {}, modelEfforts?: string) {
  const name = newName();
  const seen: Observed = {
    userTexts: [],
    maxTokens: [],
    metadata: [],
    systemTexts: [],
    reasoning: [],
  };
  setAgentTestOverrides(name, {
    ...(modelEfforts !== undefined ? { modelEfforts } : {}),
    onModelCall: (ctx) => {
      seen.userTexts.push(ctx?.userTexts ?? []);
      seen.maxTokens.push(ctx?.maxTokens);
      seen.metadata.push(ctx?.metadata);
      seen.systemTexts.push(ctx?.systemText);
      seen.reasoning.push(ctx?.reasoning);
    },
  });
  const stub = env.AGENT_DO.getByName(name);
  const question = `question for ${name}`;
  const request: ConsultRequest = {
    consultId: name,
    userId: "42",
    model: "anthropic/claude-sonnet-5-5",
    system: "You are an architect.",
    messages: [{ role: "user", content: question }],
    budgetUsd: 0.5,
    ...over,
  };
  return { name, stub, seen, request, question };
}

const asOk = (r: ConsultResult) => {
  if (!r.ok) throw new Error(`consult failed: ${r.code}: ${r.message}`);
  return r;
};

describe("AgentDO.consult", () => {
  it("1 回で完結する。応答のテキスト・usage（キャッシュ込み）・実費を返す", async () => {
    const q = "design question 1";
    const t = setup({ messages: [{ role: "user", content: q }] });
    await t.stub.setScript(q, [
      {
        text: "Use an outbox.",
        usage: { input: 1000, output: 500, cacheRead: 2000, cacheWrite: 400 },
      },
    ]);
    const r = asOk(await t.stub.consult(t.request));
    expect(r.text).toBe("Use an outbox.");
    expect(r.usage).toEqual({ input: 1000, output: 500, cacheRead: 2000, cacheWrite: 400 });
    // (1000 + 500) × $1/M + 2000 × $0.1/M + 400 × $1.25/M
    expect(r.costUsd).toBeCloseTo(0.0015 + 0.0002 + 0.0005, 9);
    expect(r.model).toBe("anthropic/claude-sonnet-5-5");
  });

  it("キャッシュの単価で実費を数える（cacheRead / cacheWrite を落とさない）", async () => {
    const q = "design question 2";
    const t = setup({ messages: [{ role: "user", content: q }] });
    await t.stub.setScript(q, [
      { text: "x", usage: { input: 0, output: 0, cacheRead: 1_000_000 } },
    ]);
    const r = asOk(await t.stub.consult(t.request));
    expect(r.costUsd).toBeCloseTo(0.1, 9);
  });

  it("system と messages（履歴）をモデルに渡す。AI Gateway の metadata に userId・consultId・caller を付ける", async () => {
    const t = setup({
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "second" },
      ],
    });
    await t.stub.setScript("first", [{ text: "ok", usage: { input: 1, output: 1 } }]);
    asOk(await t.stub.consult(t.request));
    expect(t.seen.userTexts[0]).toEqual(["first", "second"]);
    expect(t.seen.systemTexts[0]).toBe("You are an architect.");
    expect(t.seen.metadata[0]).toMatchObject({
      userId: "42",
      consultId: t.name,
      caller: "consult",
    });
  });

  it("出力の上限を予約額から掛ける（希望より小さければそちらを採る）", async () => {
    // 予算 $0.001: 入力の見積り（約 1.1k トークン × 最悪 $1.25/M ≒ $0.0014）で足りず、input_too_large
    const small = setup({ budgetUsd: 0.001 });
    expect(await small.stub.consult(small.request)).toMatchObject({
      ok: false,
      code: "input_too_large",
      costUsd: 0,
    });
    expect(small.seen.userTexts).toHaveLength(0);

    // 予算 $0.005: 入力の見積り ≒ (question 約 40 バイト + 枠 1024) × 1.25/M ≒ $0.0013。残りを出力 $1/M で割った数が上限
    const t = setup({ budgetUsd: 0.005 });
    await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
    asOk(await t.stub.consult(t.request));
    const cap = t.seen.maxTokens[0] ?? 0;
    expect(cap).toBeGreaterThan(3000);
    expect(cap).toBeLessThan(4000);
    // 希望（max_output_tokens）が小さければ、そちらを採る
    const t2 = setup({ budgetUsd: 0.5, maxOutputTokens: 123 });
    await t2.stub.setScript(t2.request.messages[0]?.content ?? "", [{ text: "x" }]);
    asOk(await t2.stub.consult(t2.request));
    expect(t2.seen.maxTokens[0]).toBe(123);
    // 希望が無ければ既定の上限（8192）。予約額が十分なら既定のまま
    const t3 = setup({ budgetUsd: 0.5 });
    await t3.stub.setScript(t3.request.messages[0]?.content ?? "", [{ text: "x" }]);
    asOk(await t3.stub.consult(t3.request));
    expect(t3.seen.maxTokens[0]).toBe(8192);
  });

  it("AGENT_MODELS に無いモデルは、モデルを呼ばずに unknown_model（許可リストにはある gpt-6-astra も）", async () => {
    for (const model of ["openai/gpt-6-astra", "anthropic/claude-opus-5", "x"]) {
      const t = setup({ model });
      expect(await t.stub.consult(t.request), model).toMatchObject({
        ok: false,
        code: "unknown_model",
        costUsd: 0,
      });
      expect(t.seen.userTexts, model).toHaveLength(0);
    }
  });

  it("consult のインスタンスでなければ（名前が違う・consultId が食い違う）拒否する。タスクの DO は使えない", async () => {
    const t = setup();
    const other = env.AGENT_DO.getByName("01HZZZZZZZZZZZZZZZZZZZZZZZ");
    expect(
      await other.consult({ ...t.request, consultId: "01HZZZZZZZZZZZZZZZZZZZZZZZ" }),
    ).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await t.stub.consult({ ...t.request, consultId: newName() })).toMatchObject({
      ok: false,
      code: "invalid_request",
    });
    expect(t.seen.userTexts).toHaveLength(0);
  });

  it("壊れた依頼（予算が 0・NaN、messages が空、最後が user でない）は invalid_request", async () => {
    const bad: Partial<ConsultRequest>[] = [
      { budgetUsd: 0 },
      { budgetUsd: Number.NaN },
      { budgetUsd: -1 },
      { messages: [] },
      { messages: [{ role: "assistant", content: "x" }] },
      { maxOutputTokens: 0 },
      { maxOutputTokens: 1.5 },
    ];
    for (const over of bad) {
      const t = setup(over);
      expect(await t.stub.consult(t.request), JSON.stringify(over)).toMatchObject({
        ok: false,
        code: "invalid_request",
        costUsd: 0,
      });
      expect(t.seen.userTexts).toHaveLength(0);
    }
  });

  it("モデルの呼び出しが失敗したら model_error（それまでにかかった費用つき）", async () => {
    const t = setup();
    await t.stub.setScript(t.request.messages[0]?.content ?? "", [
      { error: "upstream 500", usage: { input: 10, output: 0 } },
    ]);
    const r = await t.stub.consult(t.request);
    expect(r).toMatchObject({ ok: false, code: "model_error", costUsd: expect.any(Number) });
    // 内部のエラー文は返さない（固定の文言）
    expect(JSON.stringify(r)).not.toContain("upstream 500");
  });

  it("モデルが usage なしで失敗したら、実費が分からないので予約額（budgetUsd）で精算させる", async () => {
    // ストリームの途中で切れた場合など、プロバイダが課金していても usage が返らないことがある（少なく数えない）
    const t = setup({ budgetUsd: 0.5 });
    await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ error: "stream cut" }]);
    const r = await t.stub.consult(t.request);
    expect(r).toMatchObject({ ok: false, code: "model_error", costUsd: 0.5 });
  });

  describe("costEstimated（costUsd が実費ではなく見積もりのとき印を立てる）", () => {
    it("予期しない例外では、予約額を costUsd にして costEstimated を立てる", async () => {
      const t = setup({ budgetUsd: 0.5 });
      // モデルを呼ぶ前の now() で例外を起こし、runConsult を予期しない例外で終わらせる
      setAgentTestOverrides(t.name, {
        now: () => {
          throw new Error("boom");
        },
      });
      const r = await t.stub.consult(t.request);
      expect(r).toMatchObject({
        ok: false,
        code: "model_error",
        costUsd: 0.5,
        costEstimated: true,
      });
    });

    it("usage の無い model_error は、予約額を costUsd にして costEstimated を立てる", async () => {
      const t = setup({ budgetUsd: 0.5 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ error: "stream cut" }]);
      const r = await t.stub.consult(t.request);
      expect(r).toMatchObject({
        ok: false,
        code: "model_error",
        costUsd: 0.5,
        costEstimated: true,
      });
    });

    it("usage の空の成功は、最悪の見積もりを costUsd にして costEstimated を立てる", async () => {
      const t = setup({ budgetUsd: 0.5 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      const r = asOk(await t.stub.consult(t.request));
      expect(r.usageMissing).toBe(true);
      expect(r.costEstimated).toBe(true);
    });

    it("実費が分かるとき（usage のある成功・失敗、入力の拒否）は立てない", async () => {
      const ok = setup();
      await ok.stub.setScript(ok.request.messages[0]?.content ?? "", [
        { text: "x", usage: { input: 1000, output: 200 } },
      ]);
      expect(await ok.stub.consult(ok.request)).not.toHaveProperty("costEstimated");

      const failed = setup();
      await failed.stub.setScript(failed.request.messages[0]?.content ?? "", [
        { error: "upstream 500", usage: { input: 10, output: 0 } },
      ]);
      const r = await failed.stub.consult(failed.request);
      expect(r).toMatchObject({ ok: false, code: "model_error" });
      expect(r).not.toHaveProperty("costEstimated");

      const bad = setup({ model: "anthropic/no-such-model" });
      const rb = await bad.stub.consult(bad.request);
      expect(rb).toMatchObject({ ok: false, code: "unknown_model", costUsd: 0 });
      expect(rb).not.toHaveProperty("costEstimated");
    });
  });

  it("終わったら、この consult のインスタンスの保存データを消す（consult ごとに別のインスタンスなので残さない）", async () => {
    const t = setup();
    await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
    asOk(await t.stub.consult(t.request));
    const tables = await runInDurableObject(t.stub, (_i, state) =>
      state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
        )
        .toArray(),
    );
    expect(tables).toEqual([]);
    // alarm も残さない（Lifecycle が予約していると、データの無い DO が起きてしまう）
    expect(await runInDurableObject(t.stub, (_i, state) => state.storage.getAlarm())).toBeNull();
  });

  describe("usage が返らない成功（少なく数えない）", () => {
    it("成功でトークンが 0 のときは、呼ぶ前の見積り（出力上限まで使った最悪の場合）で精算し、usageMissing を立てる。予約額は超えない", async () => {
      const t = setup({ budgetUsd: 0.5 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      const r = asOk(await t.stub.consult(t.request));
      expect(r.usageMissing).toBe(true);
      const maxTokens = t.seen.maxTokens[0] ?? 0;
      // scripted の単価は $1/100万トークン: 出力の上限分だけで maxTokens / 1e6 以上
      expect(r.costUsd).toBeGreaterThanOrEqual(maxTokens / 1_000_000);
      expect(r.costUsd).toBeLessThanOrEqual(0.5);
      expect(r.usage).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    });

    it("usage が返るときは今までどおり実費（見積りに置き換えない。usageMissing なし）", async () => {
      const t = setup();
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        { text: "x", usage: { input: 1000, output: 200 } },
      ]);
      const r = asOk(await t.stub.consult(t.request));
      expect(r.costUsd).toBeCloseTo(0.0012, 9);
      expect(r).not.toHaveProperty("usageMissing");
    });
  });

  describe("思考レベル（モデルごとに固定）", () => {
    it("モデルの思考レベル（sonnet=high / haiku=low / gpt-6-sol=medium）を Pi の reasoning に渡す", async () => {
      const expected: [string, string][] = [
        ["anthropic/claude-sonnet-5-5", "high"],
        ["anthropic/claude-haiku-5-5", "low"],
        ["openai/gpt-6-sol", "medium"],
      ];
      for (const [model, level] of expected) {
        const t = setup({ model });
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
        asOk(await t.stub.consult(t.request));
        expect(t.seen.reasoning[0], model).toBe(level);
      }
    });

    it("D10b: Workers AI のモデルでも consult できる（scripted の経路）。思考レベルは gpt-oss-120b=low", async () => {
      const t = setup({ model: "workers-ai/@cf/openai/gpt-oss-120b" });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      const r = asOk(await t.stub.consult(t.request));
      expect(r.model).toBe("workers-ai/@cf/openai/gpt-oss-120b");
      expect(t.seen.reasoning[0]).toBe("low");
    });

    it("依頼の effort が Pi の reasoning になる。off なら渡さない", async () => {
      const t = setup({ effort: "xhigh" });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      const r = asOk(await t.stub.consult(t.request));
      expect(t.seen.reasoning[0]).toBe("xhigh");
      expect(r.effort).toBe("xhigh");
      // off を受け付けるモデル（haiku）。sonnet-5-5 は pi-ai 1.6.1 から off を受け付けない（カタログの off が null）
      const off = setup({ model: "anthropic/claude-haiku-5-5", effort: "off" });
      await off.stub.setScript(off.request.messages[0]?.content ?? "", [{ text: "x" }]);
      asOk(await off.stub.consult(off.request));
      expect(off.seen.reasoning[0]).toBeUndefined();
      // 受け付けない off はモデルごとの既定（sonnet は high）に戻る
      const sonnetOff = setup({ effort: "off" });
      await sonnetOff.stub.setScript(sonnetOff.request.messages[0]?.content ?? "", [{ text: "x" }]);
      expect(asOk(await sonnetOff.stub.consult(sonnetOff.request)).effort).toBe("high");
      expect(sonnetOff.seen.reasoning[0]).toBe("high");
    });

    it("モデルが受け付けない effort はモデルごとの既定に戻る（gpt-6-sol は minimal 不可 → medium）", async () => {
      const t = setup({ model: "openai/gpt-6-sol", effort: "minimal" });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      const r = asOk(await t.stub.consult(t.request));
      expect(t.seen.reasoning[0]).toBe("medium");
      expect(r.effort).toBe("medium");
    });

    it("MODEL_EFFORTS の上書きが効く。off なら reasoning を渡さない", async () => {
      const t = setup({}, "anthropic/claude-sonnet-5-5=medium");
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      asOk(await t.stub.consult(t.request));
      expect(t.seen.reasoning[0]).toBe("medium");

      // off を受け付けるモデル（haiku）で確かめる（sonnet-5-5 は off を受け付けない）
      const off = setup({ model: "anthropic/claude-haiku-5-5" }, "anthropic/claude-haiku-5-5=off");
      await off.stub.setScript(off.request.messages[0]?.content ?? "", [{ text: "x" }]);
      asOk(await off.stub.consult(off.request));
      expect(off.seen.reasoning[0]).toBeUndefined();
    });

    it("不正な MODEL_EFFORTS（モデルが受け付けない値）は無視して初期値のまま", async () => {
      const t = setup({}, "anthropic/claude-sonnet-5-5=turbo");
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      asOk(await t.stub.consult(t.request));
      expect(t.seen.reasoning[0]).toBe("high");
    });

    it("思考を含めても、モデルに渡す出力の上限（maxTokens）は予約額から計算した上限を超えない", async () => {
      const t = setup({ budgetUsd: 0.005 }, "anthropic/claude-sonnet-5-5=max");
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ text: "x" }]);
      asOk(await t.stub.consult(t.request));
      expect(t.seen.reasoning[0]).toBe("max");
      const cap = t.seen.maxTokens[0] ?? 0;
      expect(cap).toBeGreaterThan(3000);
      expect(cap).toBeLessThan(4000);
    });
  });

  describe("プロバイダーの残高切れ（provider_quota_exhausted）", () => {
    // 台本の api: "openai-responses" は、createAI の経路で OpenAI の response.failed から作られるメッセージと同じ形
    // （形そのものは provider-quota.test.ts が実際の SSE で確かめる）
    const quotaStep = (code: string, usage?: { input?: number; output?: number }) => ({
      error: `${code}: You exceeded your current quota, please check your plan and billing details.`,
      api: "openai-responses",
      ...(usage ? { usage } : {}),
    });

    it("insufficient_quota / credit_balance_exhausted は provider_quota_exhausted。モデルは 1 回しか呼ばない。usage が 0 なら費用 0（見積もりの印なし）", async () => {
      for (const code of ["insufficient_quota", "credit_balance_exhausted"]) {
        const t = setup({ model: "openai/gpt-6-sol", budgetUsd: 0.5 });
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [quotaStep(code)]);
        const r = await t.stub.consult(t.request);
        expect(r, code).toMatchObject({
          ok: false,
          code: "provider_quota_exhausted",
          costUsd: 0,
        });
        expect(r, code).not.toHaveProperty("costEstimated");
        expect(t.seen.userTexts, code).toHaveLength(1);
        // message は固定文と provider 名だけ（プロバイダーの生の文面は入れない）
        if (r.ok) throw new Error("unexpected ok");
        expect(r.message).toContain("openai");
        expect(r.message).not.toContain("billing");
        expect(r.message).not.toContain(code);
      }
    });

    it("usage が報告されていれば、計算した額で精算する（見積もりの印なし）", async () => {
      const t = setup({ model: "openai/gpt-6-sol" });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        quotaStep("insufficient_quota", { input: 1000, output: 0 }),
      ]);
      const r = await t.stub.consult(t.request);
      expect(r).toMatchObject({ ok: false, code: "provider_quota_exhausted" });
      expect(r.costUsd).toBeCloseTo(0.001, 9);
      expect(r).not.toHaveProperty("costEstimated");
    });

    it("api が openai-responses でない・status がある・コードが違うときは今までどおり（model_error / model_rejected）", async () => {
      const cases = [
        { step: { error: "insufficient_quota: quota" }, code: "model_error" },
        {
          step: { error: "insufficient_quota: quota", api: "openai-responses", status: 429 },
          code: "model_error",
        },
        {
          step: { error: "credit balance is too low", api: "anthropic-messages", status: 400 },
          code: "model_rejected",
        },
        { step: { error: "server_error: boom", api: "openai-responses" }, code: "model_error" },
      ];
      for (const c of cases) {
        const t = setup({ model: "openai/gpt-6-sol" });
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [c.step]);
        expect(await t.stub.consult(t.request), JSON.stringify(c.step)).toMatchObject({
          ok: false,
          code: c.code,
        });
      }
    });
  });

  describe("モデルの 4xx と 5xx の区別", () => {
    it("リクエストの中身の問題（400 など）は model_rejected（再試行しても直らない）。費用は実費", async () => {
      for (const status of [400, 401, 403, 404, 422]) {
        const t = setup();
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [
          { error: "invalid_request_error", status, usage: { input: 10, output: 0 } },
        ]);
        const r = await t.stub.consult(t.request);
        expect(r, String(status)).toMatchObject({
          ok: false,
          code: "model_rejected",
          costUsd: expect.any(Number),
        });
        // 内部のエラー文は返さない
        expect(JSON.stringify(r)).not.toContain("invalid_request_error");
      }
    });

    it("usage が無い 4xx は費用 0（HTTP 4xx はリクエストが生成の前に拒否された応答なので課金されない。ストリームの途中の失敗とは違う）", async () => {
      const t = setup({ budgetUsd: 0.5 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [{ error: "bad", status: 400 }]);
      expect(await t.stub.consult(t.request)).toMatchObject({
        ok: false,
        code: "model_rejected",
        costUsd: 0,
      });
    });

    it("5xx・429（レート制限）・408（タイムアウト）・status なしは今までどおり model_error（再試行してよい）", async () => {
      for (const status of [500, 502, 503, 529, 429, 408, undefined]) {
        const t = setup();
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [
          { error: "upstream", ...(status !== undefined ? { status } : {}) },
        ]);
        expect(await t.stub.consult(t.request), String(status)).toMatchObject({
          ok: false,
          code: "model_error",
        });
      }
    });
  });

  describe("1 歩の見張り（ADR-08。進みが止まった・期限を過ぎたら上流も止める）", () => {
    it("consultStepWatchTimes: 自分で止める時刻 + grace は、gateway が渡した期限より必ず前（短い期限でも）", () => {
      for (const given of [1, 10, 100, 400, 1_000, 60_000, 290_000, 590_000]) {
        const t = consultStepWatchTimes(given);
        expect(t.deadlineMs, String(given)).toBeGreaterThan(0);
        expect(t.graceMs, String(given)).toBeGreaterThan(0);
        expect(t.deadlineMs + t.graceMs, String(given)).toBeLessThan(given);
      }
      // 長い期限では 5 秒手前で止め、grace は 1 秒
      expect(consultStepWatchTimes(290_000)).toEqual({ deadlineMs: 285_000, graceMs: 1_000 });
    });

    it("最初のイベントのあと進みが止まったら止め、部分の usage が返っても予約額・見積もりで精算させる（stopped: idle）", async () => {
      const t = setup({ budgetUsd: 0.5 });
      setAgentTestOverrides(t.name, { consultIdleMs: 50 });
      // 最初のイベント（start）のあと黙る。abort されると、中断と部分の usage（入力 500・出力 3）を返す
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        { text: "never", delayMs: 3_000, usage: { input: 500, output: 3 } },
      ]);
      const r = await t.stub.consult(t.request);
      expect(r).toMatchObject({
        ok: false,
        code: "model_error",
        costUsd: 0.5,
        costEstimated: true,
        stopped: "idle",
      });
    });

    it("gateway が渡した期限（deadlineMs）の少し手前で自分から止め、予約額・見積もりで精算させる（stopped: deadline）", async () => {
      const t = setup({ budgetUsd: 0.5, deadlineMs: 400 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        { text: "never", delayMs: 5_000, usage: { input: 500, output: 3 } },
      ]);
      const startedAt = Date.now();
      const r = await t.stub.consult(t.request);
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(r).toMatchObject({
        ok: false,
        code: "model_error",
        costUsd: 0.5,
        costEstimated: true,
        stopped: "deadline",
      });
    });

    it("止めたのと同時に完成した答えが届いたら、答えは返すが、費用は予約額・見積もり（usage の有無にかかわらず）", async () => {
      const t = setup({ budgetUsd: 0.5 });
      setAgentTestOverrides(t.name, { consultIdleMs: 50 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        {
          text: "late answer",
          delayMs: 3_000,
          completeOnAbort: true,
          usage: { input: 500, output: 3 },
        },
      ]);
      const r = asOk(await t.stub.consult(t.request));
      expect(r.text).toBe("late answer");
      expect(r.costUsd).toBe(0.5);
      expect(r.costEstimated).toBe(true);
    });

    it("gateway が締め切りの時刻（deadlineAt）も渡したら、往路の遅れを差し引いて、早い方で止める", async () => {
      // 往路で遅れて、受け取った時点では締め切りまで 300ms しか残っていない（相対の deadlineMs は 5 秒のまま）
      const t = setup({ budgetUsd: 0.5, deadlineMs: 5_000, deadlineAt: Date.now() + 300 });
      await t.stub.setScript(t.request.messages[0]?.content ?? "", [
        { text: "never", delayMs: 5_000, usage: { input: 500, output: 3 } },
      ]);
      const startedAt = Date.now();
      const r = await t.stub.consult(t.request);
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(r).toMatchObject({
        ok: false,
        stopped: "deadline",
        costUsd: 0.5,
        costEstimated: true,
      });
    });

    it("consultStepStopTimes: 往路の遅れと時計のずれがあっても、止める時刻 + grace < gateway の待ち < 裏の上限（道具つき・道具なし）", () => {
      // gateway の consultStepTimes と同じ式（apps/gateway/src/consult-tools.ts）: 期限 = 残り − 10 秒、待ち = 残り − 5 秒。
      // 残りが 30 秒未満なら歩を始めないので、30 秒以上だけを見る
      const gateway = (remaining: number) => ({
        deadlineMs: remaining - 10_000,
        waitMs: remaining - 5_000,
      });
      for (const remaining of [30_000, 31_000, 60_000, 300_000, 600_000]) {
        // 道具つきは待ち、道具なしは裏の上限（= remaining）が相手。厳しい方（待ち）で確かめる
        const g = gateway(remaining);
        const sentAt = 1_000_000;
        for (const transit of [0, 2_000]) {
          for (const skew of [-3_000, 0, 3_000]) {
            // agent の時計は送り手より skew だけ進んでいる（負なら遅れている）
            const receivedAt = sentAt + transit;
            const t = consultStepStopTimes(
              { deadlineMs: g.deadlineMs, deadlineAt: sentAt + g.deadlineMs },
              receivedAt + skew,
            );
            if (!t) throw new Error("no deadline");
            const stopAt = receivedAt + t.deadlineMs + t.graceMs;
            expect(stopAt - sentAt, `${remaining}/${transit}/${skew}`).toBeLessThan(g.waitMs);
            expect(g.waitMs).toBeLessThan(remaining);
          }
        }
      }
      // 締め切りの時刻が無ければ（古い gateway）相対だけ。どちらも無い・壊れていれば undefined
      expect(consultStepStopTimes({ deadlineMs: 290_000 }, 0)).toEqual(
        consultStepWatchTimes(290_000),
      );
      expect(consultStepStopTimes({}, 0)).toBeUndefined();
      expect(
        consultStepStopTimes({ deadlineMs: Number.NaN, deadlineAt: Number.NaN }, 0),
      ).toBeUndefined();
    });

    it("進み続けていれば止めない。壊れた deadlineMs は無視する（古い gateway と同じ）", async () => {
      for (const deadlineMs of [undefined, Number.NaN, -1, 0, "300" as unknown as number]) {
        const t = setup(deadlineMs === undefined ? {} : { deadlineMs });
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [
          { text: "fine", delayMs: 100, usage: { input: 10, output: 5 } },
        ]);
        const r = asOk(await t.stub.consult(t.request));
        expect(r.text, String(deadlineMs)).toBe("fine");
      }
    });

    it("歩ごとに、最初のイベントまでの時間とイベントの間の最大値（ms）を数値だけログに残す", async () => {
      const log = vi.spyOn(console, "log");
      try {
        const t = setup();
        await t.stub.setScript(t.request.messages[0]?.content ?? "", [
          { text: "fine", usage: { input: 10, output: 5 } },
        ]);
        asOk(await t.stub.consult(t.request));
        const entry = log.mock.calls
          .map((c) => c[0] as Record<string, unknown>)
          .find((v) => typeof v === "object" && v?.event === "consult_step_timing");
        expect(entry).toMatchObject({
          event: "consult_step_timing",
          consultId: t.name,
          firstEventMs: expect.any(Number),
          maxGapMs: expect.any(Number),
        });
        // 本文・利用者のデータは載せない
        expect(JSON.stringify(entry)).not.toContain(t.question);
        expect(JSON.stringify(entry)).not.toContain("fine");
        expect(Object.keys(entry ?? {}).sort()).toEqual(
          ["consultId", "event", "firstEventMs", "maxGapMs"].sort(),
        );
      } finally {
        log.mockRestore();
      }
    });
  });
});
