import { createModels, normalizeContext } from "@earendil-works/pi-ai";
import { str } from "@earendil-works/pi-schema";
import {
  ALLOWED_MODEL_IDS,
  type Effort,
  isEffort,
  modelInfo,
  piModelId,
  providerOf,
  rovoModelIdOf,
} from "@rovo/models";
import { describe, expect, it } from "vitest";
import { modelEffort, reasoningFor } from "../../src/agent/config";
import { createModelAccess, sessionModelRef } from "../../src/agent/model-access";
import { guardProvider, withPriceOverride } from "../../src/pi/guard-provider";
import { openObject } from "../../src/pi/schema";

// D10b: Workers AI のモデルが、AI バインディング（env.AI.run）経由で、tool calling と思考レベルつきで動くことを確かめる。
// 実 AI は呼ばず、バインディングは偽物（run の引数を記録し、chat completions の SSE を返す）。

const OSS = "workers-ai/@cf/openai/gpt-oss-120b";

type RunCall = { model: string; input: Record<string, unknown>; options: Record<string, unknown> };

function sse(chunks: unknown[]): Response {
  const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function fakeAI(response: () => Response) {
  const calls: RunCall[] = [];
  /** AI.gateway(id).run（provider-native。Gemini の経路）に届いた呼び出し */
  const gatewayCalls: { gatewayId: string; data: Record<string, unknown> }[] = [];
  const binding = {
    run: async (
      model: string,
      input: Record<string, unknown>,
      options: Record<string, unknown>,
    ) => {
      calls.push({ model, input, options });
      return response();
    },
    aiGatewayLogId: null,
    gateway: (gatewayId: string) => ({
      run: async (data: Record<string, unknown>) => {
        gatewayCalls.push({ gatewayId, data });
        return response();
      },
    }),
  };
  return { binding, calls, gatewayCalls };
}

// stream_options.include_usage の形: 最後に choices が空で usage だけのチャンクが来る（agents の Workers AI 用の正規化が読む）
const toolCallResponse = () =>
  sse([
    {
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "report_completion", arguments: '{"summary":"done"}' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 } },
  ]);

const context = () =>
  normalizeContext({
    systemPrompt: "you are an agent",
    messages: [{ role: "user", content: "finish the task", timestamp: 1 }],
    tools: [
      {
        name: "report_completion",
        description: "report",
        parameters: openObject({ summary: str() }),
      },
    ],
  });

describe("sessionModelRef / piModelId: Pi に渡す id", () => {
  it("Workers AI は @cf/ の id（createAI は workers-ai/ の specifier を TypeError で拒否する）。Anthropic はカタログのドット表記（agents 0.35.0 の createAI の検索の鍵）、OpenAI は rovo の id のまま", () => {
    expect(sessionModelRef(OSS)).toEqual({ provider: "cloudflare", id: "@cf/openai/gpt-oss-120b" });
    expect(sessionModelRef("anthropic/claude-sonnet-5-5")).toEqual({
      provider: "cloudflare",
      id: "anthropic/claude-sonnet-5.5",
    });
    expect(sessionModelRef("openai/gpt-6.1-sol")).toEqual({
      provider: "cloudflare",
      id: "openai/gpt-6.1-sol",
    });
  });
});

// G1（ADR-02 の PR-1）: 許可リストのすべてのモデルが、agents 0.35.0 の createAI で解決でき、Pi の registry でも
// セッションの参照（sessionModelRef）で引け、/run に正しいカタログの id で届く。本番の AI は呼ばない（偽の binding）
describe("G1: 許可リストのすべてのモデルが createAI で解決できる", () => {
  /** 上流の失敗（500 の JSON）を返す偽の binding。run に届いた model を記録する */
  const failing = () =>
    new Response(JSON.stringify({ error: { message: "fake upstream" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });

  for (const id of ALLOWED_MODEL_IDS) {
    it(`${id}: model() が投げず、id は Pi の id で、rovo の id に戻せる。registry でも引ける。/run にカタログの id で届く（Gemini は gateway の google-ai-studio に届く）`, async () => {
      const { binding, calls, gatewayCalls } = fakeAI(failing);
      const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
      const model = access.model(id);
      expect(model.id).toBe(piModelId(id));
      expect(model.provider).toBe("cloudflare");
      expect(rovoModelIdOf(model.id)).toBe(id);

      // Pi のセッションは sessionModelRef で registry からモデルを引く（AgentDO の Harness と同じ組み方）
      const models = createModels();
      models.setProvider(access.provider);
      const ref = sessionModelRef(id);
      expect(models.getModel(ref.provider, ref.id)?.id).toBe(model.id);

      await access.provider.streamSimple(model, context(), { maxTokens: 10 }).result();
      if (providerOf(id) === "google") {
        // Gemini（決裁 04）: Unified API（/run）には行かず、AI.gateway(id).run の provider-native に 1 回だけ届く
        expect(calls).toHaveLength(0);
        expect(gatewayCalls).toHaveLength(1);
        expect(gatewayCalls[0]?.gatewayId).toBe("gw-1");
        expect(gatewayCalls[0]?.data).toMatchObject({
          provider: "google-ai-studio",
          endpoint: `v1beta/models/${id.slice("google/".length)}:streamGenerateContent?alt=sse`,
        });
        return;
      }
      expect(gatewayCalls).toHaveLength(0);
      expect(calls).toHaveLength(1);
      // Workers AI は @cf/ の id、Anthropic / OpenAI は AI Gateway のカタログの id（Anthropic はドット表記）
      expect(calls[0]?.model).toBe(piModelId(id));
      expect(calls[0]?.options).toMatchObject({ gateway: { id: "gw-1" }, returnRawResponse: true });
      const endpoint = calls[0]?.options.openaiEndpoint;
      if (providerOf(id) === "openai") expect(endpoint).toBe("/v1/responses");
      if (providerOf(id) === "anthropic") expect(endpoint).toBe("/v1/messages");
      // Anthropic の経路は pi-ai の anthropic-messages を初回に遅延 import する
    }, 30_000);
  }

  // 決裁 07: gpt-6.3-astra は pi-ai 1.10.0 の gateway カタログに無く、patches/ のパッチ（pnpm の patchedDependencies）で
  // 1 項目を足している（出典は pi-ai 1.10.0 の openai.json。patches/README.md）。agents の createAI はこのカタログで /run の
  // カタログの id を決めるので、パッチが当たっていないと registry に無い素のモデルになり、provider-native に落ちる（または解決できない）。
  // 上流の gateway カタログに載った版に上げたら、パッチを消す（この試験はそのまま通るはず）
  it("openai/gpt-6.3-astra: /run（binding の run）に model openai/gpt-6.3-astra・openaiEndpoint /v1/responses で届き、provider-native に落ちない", async () => {
    const id = "openai/gpt-6.3-astra";
    const { binding, calls, gatewayCalls } = fakeAI(failing);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const model = access.model(id);
    expect(model).toMatchObject({
      id: "openai/gpt-6.3-astra",
      provider: "cloudflare",
      api: "openai-responses",
      contextWindow: 272_000,
      maxTokens: 128_000,
    });
    await access.provider.streamSimple(model, context(), { maxTokens: 10 }).result();
    expect(gatewayCalls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("openai/gpt-6.3-astra");
    expect(calls[0]?.options).toMatchObject({
      gateway: { id: "gw-1" },
      openaiEndpoint: "/v1/responses",
      returnRawResponse: true,
    });
  }, 30_000);

  it("Anthropic の rovo の id（ハイフン表記）をそのまま createAI に渡すと解決できない（piModelId が要る理由）", () => {
    const { binding } = fakeAI(failing);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const models = createModels();
    models.setProvider(access.provider);
    expect(models.getModel("cloudflare", "anthropic/claude-sonnet-5-5")).toBeUndefined();
    // 1.3.0 のセッションが持っていた参照（cloudflare/anthropic/claude-sonnet-5-5）は 0.35.0 の registry に無い（G5）
    expect(models.getModel("cloudflare", "anthropic/claude-sonnet-5.5")).toBeDefined();
  });
});

// 不変条件 6（決裁 04）: Pi に渡す Model.cost と、models_list・見積もりの単価（modelInfo().price）は同じ値。
// Gemini は rovo が Model を組むので、cost を入れ忘れるとワーカーの実費（Pi の cost.total）が 0 になる。
describe("不変条件 6: 全許可モデルの Model.cost（上書き後）が modelInfo の price と一致する", () => {
  for (const id of ALLOWED_MODEL_IDS) {
    it(id, () => {
      const { binding } = fakeAI(() => new Response("{}"));
      const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
      const cost = withPriceOverride(access.model(id)).cost;
      const price = modelInfo(id)?.price;
      if (!price) throw new Error(`price missing: ${id}`);
      expect(cost.input, id).toBe(price.inputPerMTok);
      expect(cost.output, id).toBe(price.outputPerMTok);
      expect(cost.cacheRead, id).toBe(price.cacheReadPerMTok);
      expect(cost.cacheWrite, id).toBe(price.cacheWritePerMTok);
      expect(cost.input + cost.output, id).toBeGreaterThan(0);
      const tiers = (cost as { tiers?: Record<string, number>[] }).tiers ?? [];
      expect(
        tiers.map((t) => [t.inputTokensAbove, t.input, t.output, t.cacheRead, t.cacheWrite]),
        id,
      ).toEqual(
        price.tiers.map((t) => [
          t.inputTokensAbove,
          t.inputPerMTok,
          t.outputPerMTok,
          t.cacheReadPerMTok,
          t.cacheWritePerMTok,
        ]),
      );
    });
  }
});

describe("createModelAccess: Workers AI のモデル（AI バインディング経由）", () => {
  it("model() が @cf/ の id のモデル（api: cloudflare-ai）を返し、Anthropic の id は AI Gateway のモデルのまま", () => {
    const { binding } = fakeAI(toolCallResponse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const m = access.model(OSS);
    expect(m.id).toBe("@cf/openai/gpt-oss-120b");
    expect(m.api).toBe("cloudflare-ai");
    const c = access.model("anthropic/claude-sonnet-5-5");
    expect(c.api).toBe("anthropic-messages");
  });

  it("tool calling: ツール定義を送り、tool_calls の応答を toolUse の tool call として読む。AI Gateway の ID を渡す", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const result = await access.provider
      .streamSimple(access.model(OSS), context(), { maxTokens: 500 })
      .result();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("@cf/openai/gpt-oss-120b");
    expect(calls[0]?.options).toMatchObject({ gateway: { id: "gw-1" }, returnRawResponse: true });
    const tools = calls[0]?.input.tools as { type: string; function: { name: string } }[];
    expect(tools.map((t) => [t.type, t.function.name])).toEqual([
      ["function", "report_completion"],
    ]);
    expect(result.stopReason).toBe("toolUse");
    expect(result.content.find((c) => c.type === "toolCall")).toMatchObject({
      name: "report_completion",
      arguments: { summary: "done" },
    });
    expect(result.usage).toMatchObject({ input: 120, output: 30 });
  });

  it("guardProvider 越し: 思考レベル（low）は reasoning_effort で渡り、出力上限は max_tokens に掛かる。thinking の補正は何もしない", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const guarded = guardProvider(access.provider, async () => ({
      maxTokens: 300,
      metadata: { taskId: "t1" },
      reasoning: "low",
    }));
    const result = await guarded
      .streamSimple(access.model(OSS), context(), { maxTokens: 9999 })
      .result();
    expect(result.stopReason).toBe("toolUse");
    const input = calls[0]?.input ?? {};
    expect(input.reasoning_effort).toBe("low");
    expect(input.max_tokens).toBe(300);
    expect(input).not.toHaveProperty("thinking");
  });

  it("思考オフ（reasoning を渡さない）なら reasoning_effort も送らない", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const guarded = guardProvider(access.provider, async () => ({ maxTokens: 300, metadata: {} }));
    await guarded.streamSimple(access.model(OSS), context(), {}).result();
    expect(calls[0]?.input).not.toHaveProperty("reasoning_effort");
  });

  it("上流の 4xx は cloudflare-error の diagnostic に status が載る（consult の model_rejected が判定に使う）", async () => {
    const { binding } = fakeAI(
      () => new Response(JSON.stringify({ error: { message: "bad" } }), { status: 400 }),
    );
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const result = await access.provider
      .streamSimple(access.model(OSS), context(), { maxTokens: 100 })
      .result();
    expect(result.stopReason).toBe("error");
    const d = (result.diagnostics ?? []).find((x) => x.type === "cloudflare-error");
    expect((d?.details as { status?: number } | undefined)?.status).toBe(400);
  });

  it("AI バインディングが無ければエラー", () => {
    expect(() => createModelAccess({})).toThrow("AI binding is not configured");
  });
});

// タスクの spec.effort（task_start の effort）を reasoningFor で Pi の reasoning にし、guardProvider 越しに Workers AI の
// reasoning_effort として送るまで。gpt-oss-120b の既定は low（EFFORTS の初期値）。
describe("spec.effort（タスクごとの思考レベル）→ reasoning → Workers AI の reasoning_effort", () => {
  /** そのタスクの spec.effort（無ければ undefined）で 1 回呼び、AI.run に渡った input を返す */
  async function runWith(specEffort: Effort | undefined, modelEfforts?: string) {
    const { binding, calls } = fakeAI(toolCallResponse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const reasoning = reasoningFor(specEffort, modelEffort({}, OSS, modelEfforts));
    const guarded = guardProvider(access.provider, async () => ({
      maxTokens: 300,
      metadata: { taskId: "t1" },
      ...(reasoning !== undefined ? { reasoning } : {}),
    }));
    await guarded.streamSimple(access.model(OSS), context(), {}).result();
    return calls[0]?.input ?? {};
  }

  it("spec.effort があれば、モデルの既定（low）より優先して reasoning_effort に渡る", async () => {
    for (const effort of ["medium", "high"] as const) {
      expect((await runWith(effort)).reasoning_effort, effort).toBe(effort);
    }
  });

  it("MODEL_EFFORTS の上書きよりも spec.effort が優先する", async () => {
    expect((await runWith("high", `${OSS}=medium`)).reasoning_effort).toBe("high");
    expect((await runWith(undefined, `${OSS}=medium`)).reasoning_effort).toBe("medium");
  });

  it("spec.effort が off なら reasoning を渡さない（reasoning_effort も送らない）。既定が low でも", async () => {
    expect(reasoningFor("off", "low")).toBeUndefined();
    expect(await runWith("off")).not.toHaveProperty("reasoning_effort");
  });

  it("spec.effort が無ければ従来どおりモデルの既定（low）。既定が off なら渡さない", async () => {
    expect(reasoningFor(undefined, "low")).toBe("low");
    expect((await runWith(undefined)).reasoning_effort).toBe("low");
    expect(reasoningFor(undefined, "off")).toBeUndefined();
    expect(reasoningFor(undefined, undefined)).toBeUndefined();
  });

  it("start の検査（isEffort）: 既知のレベルだけ通し、知らない値は拒否する", () => {
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(isEffort(level), level).toBe(true);
    }
    for (const bad of ["turbo", "", "HIGH", "none", 3, null, ["high"]]) {
      expect(isEffort(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});

// G6（ADR-02 の PR-1）: 思考オフ（reasoning を渡さない）の Anthropic のペイロード。pi-ai 1.6.1 から sonnet・opus 5.5 は
// カタログの thinkingLevelMap の off が null で、Pi は thinking を送らない（disabled も送らない）。haiku は off が
// disabled のままで、THINKING_OFF（guardProvider の補正）も disabled のまま送る。補正の表（THINKING_OFF）と食い違わない
describe("G6: 思考オフの Anthropic のペイロード（guardProvider 越し、/run に届く body）", () => {
  const failing = () =>
    new Response(JSON.stringify({ error: { message: "fake upstream" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });

  for (const [id, thinking] of [
    ["anthropic/claude-sonnet-5-5", undefined],
    ["anthropic/claude-opus-5-5", undefined],
    ["anthropic/claude-haiku-5-5", { type: "disabled" }],
  ] as const) {
    it(`${id}: thinking は ${JSON.stringify(thinking)}`, async () => {
      const { binding, calls } = fakeAI(failing);
      const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
      const provider = guardProvider(access.provider, async () => ({
        maxTokens: 100,
        metadata: {},
      }));
      await provider.streamSimple(access.model(id), context(), { maxTokens: 100 }).result();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.input.thinking).toEqual(thinking);
      // 思考を指定したときは disabled 以外の thinking が入る。オフとの違いがペイロードに出ていることの対照
      const on = fakeAI(failing);
      const accessOn = createModelAccess({ AI: on.binding as never, AI_GATEWAY_ID: "gw-1" });
      const guardedOn = guardProvider(accessOn.provider, async () => ({
        maxTokens: 100,
        metadata: {},
        reasoning: "low",
      }));
      await guardedOn.streamSimple(accessOn.model(id), context(), { maxTokens: 100 }).result();
      expect(on.calls[0]?.input.thinking).toBeDefined();
      expect(on.calls[0]?.input.thinking).not.toEqual({ type: "disabled" });
    }, 30_000);
  }
});
