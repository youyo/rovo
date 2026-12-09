import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Provider,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { capOutputTokens, guardProvider } from "../../src/pi/guard-provider";

const message = (model: Model<Api>): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: 0,
});

const anthropicModel = {
  id: "claude-sonnet-5-5",
  api: "anthropic-messages",
  provider: "cloudflare",
} as unknown as Model<Api>;
const scriptedModel = {
  id: "script",
  api: "scripted",
  provider: "scripted",
} as unknown as Model<Api>;
const context = { messages: [] } as unknown as TranscriptContext;

/** 上流が onPayload に payload を渡し、差し替え後の payload を返す fake */
async function run(model: Model<Api>, payload: unknown, via: "stream" | "streamSimple") {
  let seen: unknown;
  const inner = {
    stream: (
      m: Model<Api>,
      _c: unknown,
      o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
    ) => call(m, o),
    streamSimple: (
      m: Model<Api>,
      _c: unknown,
      o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
    ) => call(m, o),
  } as unknown as Provider;
  const call = (m: Model<Api>, o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown }) => {
    const out = createAssistantMessageEventStream();
    void (async () => {
      const replaced = await o?.onPayload?.(payload, m);
      seen = replaced === undefined ? payload : replaced;
      out.end(message(m));
    })();
    return out;
  };
  const guarded = guardProvider(inner, async () => ({ maxTokens: 100, metadata: {} }));
  const s = guarded[via](model, context, {} as never);
  await s.result();
  return seen as Record<string, unknown>;
}

describe("guardProvider の thinking 補正", () => {
  // pi-ai 1.8.0 のカタログでは sonnet・opus 5.5 の off が null で、Pi は思考オフでも disabled を送らない（model-access.test.ts の
  // 「思考オフの Anthropic のペイロード」の試験）。THINKING_OFF に載るのは haiku（disabled のまま）だけなので、between_tools への置き換えは起きない
  for (const via of ["stream", "streamSimple"] as const) {
    it(`sonnet・opus は表に無いので、disabled が来ても置き換えない (${via})`, async () => {
      for (const id of [
        "claude-sonnet-5-5",
        "anthropic/claude-sonnet-5-5",
        "anthropic/claude-sonnet-5.5",
        "anthropic/claude-opus-5.5",
      ]) {
        const m = { ...anthropicModel, id } as unknown as Model<Api>;
        const payload = { messages: [], thinking: { type: "disabled" } };
        expect(await run(m, payload, via), id).toEqual(payload);
      }
    });
  }

  it("haiku は between_tools を 400 で拒否するので、disabled のまま送る（Pi の id のドット表記でも）", async () => {
    for (const id of [
      "claude-haiku-5-5",
      "anthropic/claude-haiku-5-5",
      "anthropic/claude-haiku-5.5",
    ]) {
      const m = { ...anthropicModel, id } as unknown as Model<Api>;
      const payload = { messages: [], thinking: { type: "disabled" } };
      expect(await run(m, payload, "streamSimple")).toEqual(payload);
    }
  });

  it("表に無い Anthropic のモデルは置き換えない（Pi の disabled のまま）", async () => {
    const m = { ...anthropicModel, id: "claude-unknown-9" } as unknown as Model<Api>;
    const payload = { messages: [], thinking: { type: "disabled" } };
    expect(await run(m, payload, "streamSimple")).toEqual(payload);
  });

  it("thinking が disabled 以外なら変えない", async () => {
    const payload = { messages: [], thinking: { type: "adaptive", display: "summarized" } };
    expect(await run(anthropicModel, payload, "streamSimple")).toEqual(payload);
  });

  it("thinking が無ければ変えない", async () => {
    const payload = { messages: [] };
    expect(await run(anthropicModel, payload, "streamSimple")).toEqual(payload);
  });

  it("Anthropic 以外のモデルでは disabled でも変えない", async () => {
    const payload = { messages: [], thinking: { type: "disabled" } };
    expect(await run(scriptedModel, payload, "streamSimple")).toEqual(payload);
  });

  it("OpenAI（openai-responses。D10）の payload には触らない（thinking の補正は Anthropic だけ）", async () => {
    const openaiModel = {
      id: "openai/gpt-6-sol",
      api: "openai-responses",
      provider: "cloudflare",
    } as unknown as Model<Api>;
    const payload = {
      model: "gpt-6-sol",
      input: [],
      reasoning: { effort: "none" },
      thinking: { type: "disabled" },
    };
    for (const via of ["stream", "streamSimple"] as const) {
      expect(await run(openaiModel, payload, via)).toEqual(payload);
    }
  });

  it("呼び出し側の onPayload を先に実行し、その結果にも補正（出力の上限）を掛ける", async () => {
    let seen: unknown;
    const inner = {
      streamSimple: (
        m: Model<Api>,
        _c: unknown,
        o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
      ) => {
        const out = createAssistantMessageEventStream();
        void (async () => {
          seen = await o?.onPayload?.({ messages: [], max_tokens: 5000 }, m);
          out.end(message(m));
        })();
        return out;
      },
    } as unknown as Provider;
    const guarded = guardProvider(inner, async () => ({ maxTokens: 1, metadata: {} }));
    const s = guarded.streamSimple(anthropicModel, context, {
      onPayload: (p: unknown) => ({ ...(p as object), extra: 1 }),
    } as never);
    await s.result();
    // guard の上限（maxTokens: 1）が、呼び出し側の onPayload の結果に掛かる
    expect(seen).toEqual({ messages: [], max_tokens: 1, extra: 1 });
  });
});

/** 上流の streamSimple / stream が受け取った options を記録する */
async function runOptions(
  verdict: { maxTokens: number; metadata: Record<string, unknown>; reasoning?: string },
  via: "stream" | "streamSimple",
  options: Record<string, unknown> = {},
) {
  let seen: Record<string, unknown> = {};
  const inner = {
    stream: (m: Model<Api>, _c: unknown, o?: Record<string, unknown>) => call(m, o),
    streamSimple: (m: Model<Api>, _c: unknown, o?: Record<string, unknown>) => call(m, o),
  } as unknown as Provider;
  const call = (m: Model<Api>, o?: Record<string, unknown>) => {
    seen = o ?? {};
    const out = createAssistantMessageEventStream();
    out.end(message(m));
    return out;
  };
  const guarded = guardProvider(inner, async () => verdict as never);
  await guarded[via](anthropicModel, context, options as never).result();
  return seen;
}

describe("guardProvider の思考レベル（reasoning）", () => {
  it("guard が返した reasoning を streamSimple の options.reasoning に渡す", async () => {
    for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      const seen = await runOptions(
        { maxTokens: 100, metadata: {}, reasoning: level },
        "streamSimple",
      );
      expect(seen.reasoning).toBe(level);
    }
  });

  it("reasoning が無い（= off）なら渡さない。呼び出し側が渡していても消す（モデルごとの固定を優先）", async () => {
    const none = await runOptions({ maxTokens: 100, metadata: {} }, "streamSimple");
    expect("reasoning" in none).toBe(false);
    const overridden = await runOptions({ maxTokens: 100, metadata: {} }, "streamSimple", {
      reasoning: "high",
    });
    expect(overridden.reasoning).toBeUndefined();
    const replaced = await runOptions(
      { maxTokens: 100, metadata: {}, reasoning: "low" },
      "streamSimple",
      { reasoning: "high" },
    );
    expect(replaced.reasoning).toBe("low");
  });

  it("stream（簡易でない経路）には reasoning を足さない", async () => {
    const seen = await runOptions({ maxTokens: 100, metadata: {}, reasoning: "high" }, "stream");
    expect("reasoning" in seen).toBe(false);
  });

  it("maxTokens は guard の上限を超えない（思考を含めた出力の上限）", async () => {
    const seen = await runOptions(
      { maxTokens: 100, metadata: {}, reasoning: "high" },
      "streamSimple",
      { maxTokens: 5000 },
    );
    expect(seen.maxTokens).toBe(100);
  });
});

describe("guardProvider の出力上限の二重化（payload）", () => {
  it("送る直前の payload の max_tokens / max_output_tokens が guard の上限を超えていたら上限へ下げる", async () => {
    const m = anthropicModel;
    let seen: unknown;
    const inner = {
      streamSimple: (
        mm: Model<Api>,
        _c: unknown,
        o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
      ) => {
        const out = createAssistantMessageEventStream();
        void (async () => {
          seen = await o?.onPayload?.(
            { max_tokens: 5000, max_output_tokens: 7000, messages: [] },
            mm,
          );
          out.end(message(mm));
        })();
        return out;
      },
    } as unknown as Provider;
    const guarded = guardProvider(
      inner,
      async () => ({ maxTokens: 100, metadata: {}, reasoning: "high" }) as never,
    );
    await guarded.streamSimple(m, context, {} as never).result();
    expect(seen).toEqual({ max_tokens: 100, max_output_tokens: 100, messages: [] });
  });

  it("max_completion_tokens（Workers AI の一部のモデルの quirk が書き換える先）も上限へ下げる（D10b）", async () => {
    let seen: unknown;
    const inner = {
      streamSimple: (
        mm: Model<Api>,
        _c: unknown,
        o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
      ) => {
        const out = createAssistantMessageEventStream();
        void (async () => {
          seen = await o?.onPayload?.({ max_completion_tokens: 9000, messages: [] }, mm);
          out.end(message(mm));
        })();
        return out;
      },
    } as unknown as Provider;
    const guarded = guardProvider(inner, async () => ({ maxTokens: 100, metadata: {} }));
    await guarded.streamSimple(anthropicModel, context, {} as never).result();
    expect(seen).toEqual({ max_completion_tokens: 100, messages: [] });
  });

  it("上限以下なら変えない", async () => {
    const payload = { max_tokens: 50, messages: [] };
    let seen: unknown;
    const inner = {
      streamSimple: (
        mm: Model<Api>,
        _c: unknown,
        o?: { onPayload?: (p: unknown, m: Model<Api>) => unknown },
      ) => {
        const out = createAssistantMessageEventStream();
        void (async () => {
          seen = await o?.onPayload?.(payload, mm);
          out.end(message(mm));
        })();
        return out;
      },
    } as unknown as Provider;
    const guarded = guardProvider(inner, async () => ({ maxTokens: 100, metadata: {} }));
    await guarded.streamSimple(anthropicModel, context, {} as never).result();
    expect(seen).toEqual(payload);
  });
});

describe("capOutputTokens: budget 方式の thinking", () => {
  it("max_tokens を下げたとき、budget_tokens が max_tokens 未満になるよう下げる", () => {
    const out = capOutputTokens(
      { max_tokens: 16_000, thinking: { type: "enabled", budget_tokens: 8_000 } },
      6_000,
    ) as { max_tokens: number; thinking: { type: string; budget_tokens?: number } };
    expect(out.max_tokens).toBe(6_000);
    expect(out.thinking.type).toBe("enabled");
    expect(out.thinking.budget_tokens).toBeLessThan(6_000);
    expect(out.thinking.budget_tokens).toBeGreaterThanOrEqual(1_024);
  });

  it("下げた budget が最小（1,024）を割るなら、thinking を無効にする", () => {
    const out = capOutputTokens(
      { max_tokens: 16_000, thinking: { type: "enabled", budget_tokens: 8_000 } },
      1_500,
    ) as { max_tokens: number; thinking: { type: string; budget_tokens?: number } };
    expect(out.max_tokens).toBe(1_500);
    expect(out.thinking).toEqual({ type: "disabled" });
  });

  it("budget が max_tokens 未満のままなら触らない。thinking が無い payload も触らない", () => {
    const a = { max_tokens: 4_000, thinking: { type: "enabled", budget_tokens: 2_000 } };
    expect(capOutputTokens(a, 6_000)).toBe(a);
    const b = { max_tokens: 16_000 };
    expect(capOutputTokens(b, 6_000)).toEqual({ max_tokens: 6_000 });
  });
});

describe("capOutputTokens: Gemini（@google/genai の params の config.maxOutputTokens）", () => {
  it("config.maxOutputTokens が上限を超えたら下げる。ほかの config は残し、元のオブジェクトは書き換えない", () => {
    const p = {
      model: "gemini-4-hydrogen",
      contents: [],
      config: { maxOutputTokens: 9_999, thinkingConfig: { thinkingLevel: "LOW" } },
    };
    const out = capOutputTokens(p, 300) as typeof p;
    expect(out.config).toEqual({ maxOutputTokens: 300, thinkingConfig: { thinkingLevel: "LOW" } });
    expect(p.config.maxOutputTokens).toBe(9_999);
  });

  it("上限以下・config の無い payload は触らない（同じオブジェクト）", () => {
    const a = { model: "x", config: { maxOutputTokens: 200 } };
    expect(capOutputTokens(a, 300)).toBe(a);
    const b = { model: "x", contents: [] };
    expect(capOutputTokens(b, 300)).toBe(b);
  });
});

describe("guardProvider の単価の上書き", () => {
  /** 上流が受け取った model.cost と、返した usage.cost を記録する fake */
  async function seenCost(model: Model<Api>) {
    let seen: Model<Api>["cost"] | undefined;
    const call = (m: Model<Api>) => {
      seen = m.cost;
      const out = createAssistantMessageEventStream();
      queueMicrotask(() => {
        const msg = message(m);
        out.push({ type: "done", reason: "stop", message: msg });
        out.end(msg);
      });
      return out;
    };
    const inner = { stream: call, streamSimple: call } as unknown as Provider;
    const guarded = guardProvider(inner, async () => ({ maxTokens: 100, metadata: {} }));
    await guarded.streamSimple(model, context, {}).result();
    return seen;
  }

  const catalogCost = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };

  it("pi-ai 1.8.0 で sonnet-5-5 の cacheRead がカタログで 0.1 に直り、上書きは無い。Pi の id（ドット表記）でも cost はそのまま渡す", async () => {
    for (const id of ["anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5.5"]) {
      const model = {
        id,
        api: "anthropic-messages",
        provider: "cloudflare",
        cost: { ...catalogCost, cacheRead: 0.1 },
      } as unknown as Model<Api>;
      expect(await seenCost(model), id).toEqual({ ...catalogCost, cacheRead: 0.1 });
    }
  });

  it("上書きの無いモデルの cost はそのまま渡す", async () => {
    const model = {
      id: "anthropic/claude-haiku-5-5",
      api: "anthropic-messages",
      provider: "cloudflare",
      cost: { ...catalogCost, cacheRead: 0.1 },
    } as unknown as Model<Api>;
    expect(await seenCost(model)).toEqual({ ...catalogCost, cacheRead: 0.1 });
  });
});
