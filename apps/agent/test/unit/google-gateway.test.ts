import { type AssistantMessage, createModels, normalizeContext } from "@earendil-works/pi-ai";
import { str } from "@earendil-works/pi-schema";
import { ALLOWED_MODEL_IDS, computeCostUsd, modelInfo } from "@rovo/models";
import { createAI } from "agents/models/pi-ai";
import { describe, expect, it } from "vitest";
import { googleGatewayFetch, googleModel } from "../../src/agent/google-gateway";
import { createModelAccess, sessionModelRef } from "../../src/agent/model-access";
import { runModelStep } from "../../src/model-step";
import { applyConsultCacheControl } from "../../src/pi/consult-cache";
import { guardProvider, isRequestRejection, upstreamStatus } from "../../src/pi/guard-provider";
import { openObject } from "../../src/pi/schema";

// Gemini 4（決裁 04）: pi-ai の google-generative-ai の transport の fetch を、AI バインディングの
// AI.gateway(<AI_GATEWAY_ID>).run({ provider: "google-ai-studio", ... }) に向ける薄い層。
// 実 AI は呼ばない。バインディングは偽物（gateway(id).run の引数を記録し、Gemini の SSE を返す）。

const HYDROGEN = "google/gemini-4-hydrogen";
const SIG = "c2lnbmF0dXJlLTE="; // base64 の thought_signature（pi は base64 でない署名を捨てる）

type GatewayCall = {
  gatewayId: string;
  data: { provider: string; endpoint: string; headers: Record<string, unknown>; query: unknown };
  options: { signal?: AbortSignal } | undefined;
};

function geminiSse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\r\n\r\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function fakeAI(respond: (call: GatewayCall) => Response) {
  const calls: GatewayCall[] = [];
  const runCalls: unknown[] = [];
  const binding = {
    run: async (...args: unknown[]) => {
      runCalls.push(args);
      return new Response("{}", { status: 500 });
    },
    aiGatewayLogId: null,
    gateway: (gatewayId: string) => ({
      run: async (data: GatewayCall["data"], options?: GatewayCall["options"]) => {
        const call = { gatewayId, data, options };
        calls.push(call);
        return respond(call);
      },
    }),
  };
  return { binding, calls, runCalls };
}

const usage = {
  promptTokenCount: 47,
  candidatesTokenCount: 12,
  thoughtsTokenCount: 42,
  totalTokenCount: 101,
};

/** thinking → functionCall（署名付き）。最後のチャンクに finishReason と usage */
const toolCallResponse = () =>
  geminiSse([
    {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "I should call the tool.", thought: true }] },
          index: 0,
        },
      ],
    },
    {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              {
                functionCall: { id: "fc-1", name: "get_weather", args: { city: "Tokyo" } },
                thoughtSignature: SIG,
              },
            ],
          },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: usage,
    },
  ]);

const textResponse = () =>
  geminiSse([
    {
      candidates: [
        {
          content: { role: "model", parts: [{ text: "Sunny." }] },
          finishReason: "STOP",
          index: 0,
        },
      ],
      usageMetadata: {
        promptTokenCount: 80,
        candidatesTokenCount: 3,
        thoughtsTokenCount: 10,
        totalTokenCount: 93,
      },
    },
  ]);

const tools = [
  {
    name: "get_weather",
    description: "Get the weather of a city",
    parameters: openObject({ city: str() }),
  },
];

const context = () =>
  normalizeContext({
    systemPrompt: "you are an agent",
    messages: [{ role: "user", content: "What is the weather in Tokyo?", timestamp: 1 }],
    tools,
  });

function access(binding: unknown, gatewayId = "gw-1") {
  return createModelAccess({ AI: binding as never, AI_GATEWAY_ID: gatewayId });
}

function guarded(a: ReturnType<typeof access>, verdict: Record<string, unknown> = {}) {
  return guardProvider(a.provider, async () => ({
    maxTokens: 300,
    metadata: { taskId: "t-gemini", caller: "review" },
    ...verdict,
  }));
}

describe("Gemini のモデル（rovo の側で組む Pi の Model）", () => {
  it("rovo の id のまま、api は google-generative-ai、provider は cloudflare。Model.cost は modelInfo の price と同じ値", () => {
    const { binding } = fakeAI(toolCallResponse);
    const a = access(binding);
    for (const id of ["google/gemini-4-carbon", "google/gemini-4-neon", HYDROGEN]) {
      const m = a.model(id);
      const price = modelInfo(id)?.price;
      expect(m.id, id).toBe(id);
      expect(m.api, id).toBe("google-generative-ai");
      expect(m.provider, id).toBe("cloudflare");
      expect(m.reasoning, id).toBe(true);
      expect(m.cost, id).toEqual({
        input: price?.inputPerMTok,
        output: price?.outputPerMTok,
        cacheRead: price?.cacheReadPerMTok,
        cacheWrite: price?.cacheWritePerMTok,
      });
      // Pi のセッションは registry から sessionModelRef で引く
      const models = createModels();
      models.setProvider(a.provider);
      const ref = sessionModelRef(id);
      expect(models.getModel(ref.provider, ref.id)?.id, id).toBe(id);
    }
  });

  it("許可リストに無い Gemini（argon）は model() が投げる（使えない）", () => {
    const { binding } = fakeAI(toolCallResponse);
    expect(() => access(binding).model("google/gemini-4-argon")).toThrow();
  });
});

// ADR-06: agents 0.35.1 以降の createAI は、provider の registry に google/gemini-* を自前で載せる（inputLimits つき）。
// pi-ai の Models.getModel は最初の一致を返すので、rovo の Gemini（googleModels()）の前に agents の分があると、Pi の
// セッションは agents のオブジェクトを使う（PRICE_OVERRIDES や画像の扱いが rovo の定義からずれる）。registry から引ける
// google-generative-ai のモデルは rovo が組んだものだけで、許可リストに無い Gemini は引けないことを、入口ごとに固定する。
describe("ADR-06: registry の Gemini は rovo が組んだものだけ（agents の google/ と二重にならない）", () => {
  const GOOGLE_IDS = ALLOWED_MODEL_IDS.filter(
    (id) => modelInfo(id)?.api === "google-generative-ai",
  );
  const NOT_ALLOWED = ["google/gemini-4-argon", "google/gemini-3.1-pro", "google/gemini-2.5-pro"];

  /** registry の一覧（Gemini の部分）が rovo の googleModel と同じ定義で、各 id がちょうど 1 件であること */
  function expectRovoGeminiOnly(label: string, list: readonly { id: string; api: string }[]) {
    const gemini = list.filter((m) => m.api === "google-generative-ai");
    expect(gemini.map((m) => m.id).sort(), label).toEqual([...GOOGLE_IDS].sort());
    for (const m of gemini) {
      expect(m, `${label}: ${m.id}`).not.toHaveProperty("inputLimits");
      expect(m, `${label}: ${m.id}`).toStrictEqual(googleModel(m.id));
    }
    for (const id of NOT_ALLOWED) {
      expect(
        list.some((m) => m.id === id),
        `${label}: ${id}`,
      ).toBe(false);
    }
  }

  for (const [name, wrap] of [
    ["createModelAccess の provider", (p: ReturnType<typeof access>["provider"]) => p],
    [
      "guardProvider 越し（AgentDO と同じ組み方）",
      (p: ReturnType<typeof access>["provider"]) =>
        guardProvider(p, async () => ({ maxTokens: 300, metadata: {} })),
    ],
  ] as const) {
    it(`${name}: getModels・getAllModels の Gemini は rovo の googleModel だけ`, () => {
      const { binding } = fakeAI(toolCallResponse);
      const provider = wrap(access(binding).provider);
      expectRovoGeminiOnly("getModels", provider.getModels());
      const all = provider.getAllModels?.();
      expect(all).toBeDefined();
      expectRovoGeminiOnly("getAllModels", all ?? []);
    });

    it(`${name}: Models の各入口（getModel・getModelOfType・getAvailable・getAllAvailable）で rovo の Gemini を引き、許可外は引けない`, async () => {
      const { binding } = fakeAI(toolCallResponse);
      const models = createModels();
      models.setProvider(wrap(access(binding).provider));
      for (const id of GOOGLE_IDS) {
        const ref = sessionModelRef(id);
        const byId = models.getModel(ref.provider, ref.id);
        expect(byId, id).not.toHaveProperty("inputLimits");
        expect(byId, id).toStrictEqual(googleModel(id));
        expect(models.getModelOfType("chat", ref.provider, ref.id), id).toStrictEqual(
          googleModel(id),
        );
      }
      for (const id of NOT_ALLOWED) {
        expect(models.getModel("cloudflare", id), id).toBeUndefined();
        expect(models.getModelOfType("chat", "cloudflare", id), id).toBeUndefined();
      }
      expectRovoGeminiOnly("getAvailable", await models.getAvailable("cloudflare"));
      expectRovoGeminiOnly("getAllAvailable", await models.getAllAvailable("cloudflare"));
    });
  }

  it("Gemini 以外（Anthropic・OpenAI・Workers AI）の registry は createAI のものから変わらない", () => {
    const { binding } = fakeAI(toolCallResponse);
    const provider = access(binding).provider;
    const inner = createAI({ binding: binding as never, id: "gw-1" }).provider;
    const nonGemini = (list: readonly { id: string; api: string }[]) =>
      list.filter((m) => m.api !== "google-generative-ai");
    expect(nonGemini(provider.getModels())).toEqual(nonGemini(inner.getModels()));
    expect(nonGemini(provider.getAllModels?.() ?? [])).toEqual(
      nonGemini(inner.getAllModels?.() ?? []),
    );
    expect(nonGemini(provider.getModels()).length).toBeGreaterThan(0);
  });
});

describe("guardProvider 越しに AI.gateway(id).run（google-ai-studio）へ送る", () => {
  it("streamGenerateContent?alt=sse に、許可したヘッダー（content-type と cf-aig-metadata）だけで送る。SDK の認証ヘッダーは落とす", async () => {
    const { binding, calls, runCalls } = fakeAI(toolCallResponse);
    const a = access(binding);
    await guarded(a, { reasoning: "low" }).streamSimple(a.model(HYDROGEN), context(), {}).result();
    expect(runCalls).toHaveLength(0); // env.AI.run（Unified API）には行かない
    expect(calls).toHaveLength(1);
    const call = calls[0] as GatewayCall;
    expect(call.gatewayId).toBe("gw-1");
    expect(call.data.provider).toBe("google-ai-studio");
    expect(call.data.endpoint).toBe(
      "v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse",
    );
    const names = Object.keys(call.data.headers)
      .map((h) => h.toLowerCase())
      .sort();
    expect(names).toEqual(["cf-aig-metadata", "content-type"]);
    expect(names).not.toContain("x-goog-api-key");
    expect(JSON.stringify(call)).not.toContain("held-by-ai-gateway");
    expect(JSON.parse(String(call.data.headers["cf-aig-metadata"]))).toEqual({
      taskId: "t-gemini",
      caller: "review",
    });
    expect(call.options?.signal).toBeUndefined();
  });

  it("body: 出力上限は guard の maxTokens（呼び出し側の値より小さい方）、思考は low、systemInstruction と tools が載る", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const a = access(binding);
    await guarded(a, { reasoning: "low" })
      .streamSimple(a.model(HYDROGEN), context(), { maxTokens: 9999 })
      .result();
    const body = calls[0]?.data.query as Record<string, Record<string, unknown>>;
    expect(body.generationConfig).toMatchObject({
      maxOutputTokens: 300,
      thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" },
    });
    expect(JSON.stringify(body.systemInstruction)).toContain("you are an agent");
    expect(JSON.stringify(body.tools)).toContain("get_weather");
    expect(JSON.stringify(body.contents)).toContain("What is the weather in Tokyo?");
    expect(body).not.toHaveProperty("model");
  });

  it("思考を指定しない（off）・stream（simple でない側）でも、思考は low で送る（Gemini 4 は思考を止められない）", async () => {
    for (const via of ["streamSimple", "stream"] as const) {
      const { binding, calls } = fakeAI(toolCallResponse);
      const a = access(binding);
      await guarded(a)[via](a.model(HYDROGEN), context(), {}).result();
      const body = calls[0]?.data.query as { generationConfig: Record<string, unknown> };
      expect(body.generationConfig.thinkingConfig, via).toMatchObject({ thinkingLevel: "LOW" });
      expect(body.generationConfig.maxOutputTokens, via).toBe(300);
    }
  });

  it("guard が止めたら上流を呼ばない（Gemini も guard の外に出ない）", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const a = access(binding);
    const blocked = guardProvider(a.provider, async () => ({ block: "budget" }));
    const result = await blocked.streamSimple(a.model(HYDROGEN), context(), {}).result();
    expect(result.stopReason).toBe("error");
    expect(calls).toHaveLength(0);
  });

  it("応答: 思考と functionCall（thoughtSignature 付き）を読み、usage.output に思考を含め、cost.total は rovo の単価の計算と一致", async () => {
    const { binding } = fakeAI(toolCallResponse);
    const a = access(binding);
    const result = await guarded(a, { reasoning: "low" })
      .streamSimple(a.model(HYDROGEN), context(), {})
      .result();
    expect(result.stopReason).toBe("toolUse");
    expect(result.api).toBe("google-generative-ai");
    expect(result.provider).toBe("cloudflare");
    expect(result.model).toBe(HYDROGEN);
    expect(result.content.find((c) => c.type === "thinking")).toMatchObject({
      thinking: "I should call the tool.",
    });
    expect(result.content.find((c) => c.type === "toolCall")).toMatchObject({
      id: "fc-1",
      name: "get_weather",
      arguments: { city: "Tokyo" },
      thoughtSignature: SIG,
    });
    expect(result.usage).toMatchObject({ input: 47, output: 54, cacheRead: 0, cacheWrite: 0 });
    const price = modelInfo(HYDROGEN)?.price;
    if (!price) throw new Error("price missing");
    const expected = computeCostUsd(price, { input: 47, output: 54, cacheRead: 0, cacheWrite: 0 });
    expect(result.usage.cost.total).toBeCloseTo(expected, 12);
    expect(expected).toBeCloseTo((47 * 1.5 + 54 * 7.5) / 1e6, 12);
  });

  it("2 往復目: 1 回目の functionCall の thoughtSignature と id を、そのまま返す（tool result も載る）", async () => {
    let n = 0;
    const { binding, calls } = fakeAI(() => (n++ === 0 ? toolCallResponse() : textResponse()));
    const a = access(binding);
    const g = guarded(a, { reasoning: "low" });
    const first = await g.streamSimple(a.model(HYDROGEN), context(), {}).result();
    const call = first.content.find((c) => c.type === "toolCall");
    if (call?.type !== "toolCall") throw new Error("no tool call");
    const second = normalizeContext({
      systemPrompt: "you are an agent",
      messages: [
        { role: "user", content: "What is the weather in Tokyo?", timestamp: 1 },
        first as AssistantMessage,
        {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: "sunny" }],
          isError: false,
          timestamp: 2,
        },
      ],
      tools,
    });
    const final = await g.streamSimple(a.model(HYDROGEN), second, {}).result();
    expect(final.stopReason).toBe("stop");
    expect(final.content.find((c) => c.type === "text")).toMatchObject({ text: "Sunny." });
    const body = calls[1]?.data.query as {
      contents: { role: string; parts: Record<string, unknown>[] }[];
    };
    const modelTurn = body.contents.find((c) => c.role === "model");
    const fc = modelTurn?.parts.find((p) => p.functionCall !== undefined);
    expect(fc).toMatchObject({
      functionCall: { id: "fc-1", name: "get_weather", args: { city: "Tokyo" } },
      thoughtSignature: SIG,
    });
    expect(JSON.stringify(body.contents)).toContain("sunny");
  });

  it("上流の 4xx / 5xx: 再試行しない（上流へ 1 回）。cloudflare-error の diagnostic に status が載る（model_rejected の判定に使う）", async () => {
    for (const status of [400, 500, 429]) {
      const { binding, calls } = fakeAI(
        () =>
          new Response(JSON.stringify({ error: { code: status, message: "fake", status: "X" } }), {
            status,
            headers: { "content-type": "application/json" },
          }),
      );
      const a = access(binding);
      const result = await guarded(a).streamSimple(a.model(HYDROGEN), context(), {}).result();
      expect(calls, String(status)).toHaveLength(1);
      expect(result.stopReason, String(status)).toBe("error");
      expect(upstreamStatus(result), String(status)).toBe(status);
      expect(isRequestRejection(upstreamStatus(result)), String(status)).toBe(status === 400);
    }
  });

  it("AI_GATEWAY_ID が空なら上流を呼ばずにエラー（どのゲートウェイの鍵を使うか分からない）", async () => {
    const { binding, calls, runCalls } = fakeAI(toolCallResponse);
    const a = access(binding, "");
    const result = await guarded(a).streamSimple(a.model(HYDROGEN), context(), {}).result();
    expect(result.stopReason).toBe("error");
    expect(calls).toHaveLength(0);
    expect(runCalls).toHaveLength(0);
  });

  it("中断の signal を gateway の run に渡す", async () => {
    const { binding, calls } = fakeAI(toolCallResponse);
    const a = access(binding);
    const controller = new AbortController();
    await guarded(a)
      .streamSimple(a.model(HYDROGEN), context(), { signal: controller.signal })
      .result();
    expect(calls[0]?.options?.signal).toBeInstanceOf(AbortSignal);
  });
});

describe("googleGatewayFetch（SDK の fetch の差し替え。fail closed）", () => {
  const gateway = () => {
    const seen: unknown[] = [];
    return {
      seen,
      gw: {
        run: async (data: unknown) => {
          seen.push(data);
          return new Response("{}");
        },
      },
    };
  };
  const init = {
    method: "POST",
    body: JSON.stringify({ contents: [] }),
    headers: { "x-goog-api-key": "k" },
  };

  it("決まった URL（AI Studio の host・このモデルの generateContent / streamGenerateContent）以外は送らずに失敗する", async () => {
    const { gw, seen } = gateway();
    const f = googleGatewayFetch(gw as never, {
      wireModelId: "gemini-4-hydrogen",
      metadata: undefined,
    });
    for (const url of [
      "https://evil.example.com/v1beta/models/gemini-4-hydrogen:generateContent",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:generateContent",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:countTokens",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse&key=x",
      "https://generativelanguage.googleapis.com/v1beta/files",
    ]) {
      await expect(f(url, init), url).rejects.toThrow();
    }
    expect(seen).toHaveLength(0);
    await f(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent",
      init,
    );
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).not.toContain("x-goog-api-key");
  });

  it("metadata はスカラーだけを cf-aig-metadata に載せる（入れ子は落とす）。無ければ付けない", async () => {
    const { gw, seen } = gateway();
    const url =
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent";
    await googleGatewayFetch(gw as never, {
      wireModelId: "gemini-4-hydrogen",
      metadata: { taskId: "t1", n: 1, nested: { a: 1 } },
    })(url, init);
    await googleGatewayFetch(gw as never, {
      wireModelId: "gemini-4-hydrogen",
      metadata: undefined,
    })(url, init);
    const h0 = (seen[0] as { headers: Record<string, string> }).headers;
    expect(JSON.parse(h0["cf-aig-metadata"] as string)).toEqual({ taskId: "t1", n: 1 });
    expect((seen[1] as { headers: Record<string, string> }).headers).toEqual({
      "content-type": "application/json",
    });
  });
});

describe("consult・レビューの経路（runModelStep）でも Gemini は guardProvider を通る", () => {
  it("metadata（userId・consultId・caller）が cf-aig-metadata に載り、出力の上限は maxTokens。道具の往復で署名が次の歩に戻る", async () => {
    const { binding, calls } = fakeAI(() =>
      calls.length === 1 ? toolCallResponse() : textResponse(),
    );
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const price = modelInfo(HYDROGEN)?.price;
    if (!price) throw new Error("price");
    const base = {
      provider: access.provider,
      model: access.model(HYDROGEN),
      price,
      tools: [
        { name: "get_weather", description: "weather", parameters: openObject({ city: str() }) },
      ],
      maxTokens: 300,
      metadata: { userId: "u1", consultId: "c1", caller: "consult" },
      reasoning: "low" as const,
      // 本番の consult と同じ onPayload（Anthropic 用のキャッシュの印。Gemini の body には何も足さない）
      onPayload: (payload: unknown, m: Parameters<typeof applyConsultCacheControl>[0]) =>
        applyConsultCacheControl(m, payload, { lastMessage: true }),
      now: 1,
    };
    const first = await runModelStep({
      ...base,
      messages: [{ role: "user", content: "weather in Tokyo?" }],
    });
    expect(first.kind).toBe("ok");
    if (first.kind !== "ok") return;
    expect(first.toolCalls.map((t) => t.name)).toEqual(["get_weather"]);
    const call0 = calls[0];
    expect(call0?.data.headers["x-goog-api-key"]).toBeUndefined();
    expect(JSON.parse(call0?.data.headers["cf-aig-metadata"] as string)).toEqual({
      userId: "u1",
      consultId: "c1",
      caller: "consult",
    });
    if (!call0) throw new Error("no call");
    expect(
      (call0.data.query as { generationConfig: { maxOutputTokens: number } }).generationConfig
        .maxOutputTokens,
    ).toBe(300);
    // 実費は単価表から（出力 = candidates 12 + thoughts 42）
    expect(first.costUsd).toBeCloseTo(
      computeCostUsd(price, { input: 47, output: 54, cacheRead: 0, cacheWrite: 0 }),
      12,
    );

    const tc = first.toolCalls[0];
    if (!tc) throw new Error("no tool call");
    const second = await runModelStep({
      ...base,
      messages: [
        { role: "user", content: "weather in Tokyo?" },
        { role: "assistant", text: first.text, toolCalls: first.toolCalls, content: first.content },
        { role: "toolResult", id: tc.id, name: tc.name, text: "sunny", isError: false },
      ],
    });
    expect(second.kind).toBe("ok");
    for (const c of calls) {
      const body = JSON.stringify(c.data.query);
      expect(body).not.toContain("cache_control");
      expect(c.data.query).toHaveProperty("contents");
      expect(c.data.query).not.toHaveProperty("model");
      expect(c.data.query).not.toHaveProperty("messages");
    }
    const call1 = calls[1];
    if (!call1) throw new Error("no second call");
    const contents = (
      call1.data.query as { contents: { role: string; parts: Record<string, unknown>[] }[] }
    ).contents;
    const fc = contents
      .find((c) => c.role === "model")
      ?.parts.find((p) => p.functionCall !== undefined);
    expect(fc).toMatchObject({ functionCall: { name: "get_weather" }, thoughtSignature: SIG });
  });
});
