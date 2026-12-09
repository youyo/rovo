import { type AssistantMessage, normalizeContext } from "@earendil-works/pi-ai";
import { modelInfo } from "@rovo/models";
import { describe, expect, it } from "vitest";
import { createModelAccess } from "../../src/agent/model-access";
import { runModelStep } from "../../src/model-step";
import {
  guardProvider,
  isProviderQuotaExhausted,
  upstreamStatus,
} from "../../src/pi/guard-provider";
import realCreditExhausted from "./fixtures/openai-credit-balance-exhausted.json";

// プロバイダーの残高切れ（OpenAI の response.failed の insufficient_quota / credit_balance_exhausted）の判定。
// 手書きの AssistantMessage ではなく、偽の AI バインディングから実際の SSE を流し、createAI（agents）→ pi-ai の
// processResponsesStream の経路を通して作られたメッセージで確かめる（pi-ai / agents の版が変わって形が変われば赤くなる）。

const OPENAI = "openai/gpt-6-sol";

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** OpenAI Responses の response.failed（error.code / error.message）を返す SSE */
function failedSse(code: string, message: string): Response {
  return sse([
    { type: "response.created", response: { id: "resp_1", status: "in_progress" } },
    {
      type: "response.failed",
      response: { id: "resp_1", status: "failed", error: { code, message } },
    },
  ]);
}

/**
 * 偽の AI バインディング。agents 0.35.0 の createAI は、Workers AI も AI Gateway のカタログのモデル（Anthropic・OpenAI）も
 * env.AI.run(<カタログの id>, input, { gateway, openaiEndpoint, returnRawResponse }) を通る（/run）。
 * 0.28.1 の経路（gateway(id).run の universal endpoint）は使われないので、呼ばれたら記録して分かるようにする
 */
function fakeAI(response: () => Response) {
  const calls: {
    kind: "run" | "gateway";
    model?: string;
    input: unknown;
    options?: Record<string, unknown>;
  }[] = [];
  const binding = {
    run: async (model: string, input: unknown, options?: Record<string, unknown>) => {
      calls.push({ kind: "run", model, input, ...(options ? { options } : {}) });
      return response();
    },
    gateway: (_id: string) => ({
      run: async (input: unknown) => {
        calls.push({ kind: "gateway", input });
        return response();
      },
    }),
    aiGatewayLogId: null,
  };
  return { binding, calls };
}

const context = () =>
  normalizeContext({
    systemPrompt: "you are an architect",
    messages: [{ role: "user", content: "question", timestamp: 1 }],
  });

async function callModel(model: string, response: () => Response) {
  const { binding, calls } = fakeAI(response);
  const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
  const message = await access.provider
    .streamSimple(access.model(model), context(), { maxTokens: 100 })
    .result();
  return { message, calls };
}
const callOpenAI = (response: () => Response) => callModel(OPENAI, response);

describe("response.failed の形（createAI の経路）", () => {
  it("insufficient_quota: api は openai-responses、status は無し、errorMessage は「<code>: <message>」", async () => {
    const { message, calls } = await callOpenAI(() =>
      failedSse("insufficient_quota", "You exceeded your current quota."),
    );
    expect(calls).toHaveLength(1);
    // /run の経路: カタログの id と、OpenAI の Responses の形式（openaiEndpoint）で AI Gateway に送る
    expect(calls[0]).toMatchObject({
      kind: "run",
      model: "openai/gpt-6-sol",
      options: {
        gateway: { id: "gw-1" },
        openaiEndpoint: "/v1/responses",
        returnRawResponse: true,
      },
    });
    expect(message.stopReason).toBe("error");
    expect(message.api).toBe("openai-responses");
    expect(upstreamStatus(message)).toBeUndefined();
    expect(message.errorMessage).toBe("insufficient_quota: You exceeded your current quota.");
  });
});

describe("isProviderQuotaExhausted（残高切れの判定。createAI の経路で作ったメッセージ）", () => {
  it("response.failed の insufficient_quota と credit_balance_exhausted は真", async () => {
    for (const code of ["insufficient_quota", "credit_balance_exhausted"]) {
      const { message } = await callOpenAI(() => failedSse(code, "Please try your request again."));
      expect(isProviderQuotaExhausted(message), code).toBe(true);
    }
  });

  it("別のコード・部分一致・大文字違いの response.failed は偽（今までどおり model_error）", async () => {
    for (const code of [
      "server_error",
      "rate_limit_exceeded",
      "insufficient_quota_soon",
      "x_insufficient_quota",
      "Insufficient_Quota",
      "",
    ]) {
      const { message } = await callOpenAI(() => failedSse(code, "insufficient_quota"));
      expect(message.stopReason, code).toBe("error");
      expect(isProviderQuotaExhausted(message), code).toBe(false);
    }
  });

  it("message の本文に insufficient_quota があっても、コードが違えば偽（本文は見ない）", async () => {
    const { message } = await callOpenAI(() =>
      failedSse("server_error", "insufficient_quota: credit_balance_exhausted"),
    );
    expect(isProviderQuotaExhausted(message)).toBe(false);
  });

  it("SSE の error イベント（「Error Code insufficient_quota: ...」になる）は偽", async () => {
    const { message } = await callOpenAI(() =>
      sse([{ type: "error", code: "insufficient_quota", message: "You exceeded your quota." }]),
    );
    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toMatch(/^Error Code insufficient_quota/);
    expect(isProviderQuotaExhausted(message)).toBe(false);
  });

  it("HTTP 429 の insufficient_quota は偽（status がある。再試行できる 429 のまま）", async () => {
    const { message } = await callOpenAI(
      () =>
        new Response(
          JSON.stringify({
            error: { type: "insufficient_quota", code: "insufficient_quota", message: "quota" },
          }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    );
    expect(message.stopReason).toBe("error");
    expect(upstreamStatus(message)).toBe(429);
    expect(isProviderQuotaExhausted(message)).toBe(false);
  });

  it("Anthropic の 400「credit balance is too low」は偽（model_rejected のまま）", async () => {
    const { message } = await callModel(
      "anthropic/claude-sonnet-5-5",
      () =>
        new Response(
          JSON.stringify({
            type: "error",
            error: {
              type: "invalid_request_error",
              message: "Your credit balance is too low to access the Anthropic API.",
            },
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    );
    expect(message.stopReason).toBe("error");
    expect(message.api).toBe("anthropic-messages");
    expect(upstreamStatus(message)).toBe(400);
    expect(isProviderQuotaExhausted(message)).toBe(false);
    // Anthropic の経路は pi-ai の anthropic-messages を初回に遅延 import する。全体のテストを並べて流すと 5 秒を超えることがある
  }, 30_000);

  it("成功した応答は偽", async () => {
    const { message } = await callOpenAI(() =>
      sse([
        {
          type: "response.completed",
          response: {
            id: "resp_1",
            status: "completed",
            usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
          },
        },
      ]),
    );
    expect(message.stopReason).not.toBe("error");
    expect(isProviderQuotaExhausted(message)).toBe(false);
  });

  it("前置きの「rovo: 」（guardProvider が例外を包んだ形）は外して判定する。api が openai-responses でなければ偽", async () => {
    const { message } = await callOpenAI(() => failedSse("insufficient_quota", "quota"));
    expect(
      isProviderQuotaExhausted({ ...message, errorMessage: `rovo: ${message.errorMessage}` }),
    ).toBe(true);
    expect(isProviderQuotaExhausted({ ...message, api: "anthropic-messages" })).toBe(false);
    expect(isProviderQuotaExhausted({ ...message, stopReason: "aborted" })).toBe(false);
    expect(isProviderQuotaExhausted({ ...message, errorMessage: undefined })).toBe(false);
  });
});

// 本番（2026-12-08）の AI Gateway のログにあった実物の応答。ゲートウェイの HTTP は 200 で、ストリームは
// response.created → response.in_progress → error（error.type / error.code が入れ子。message は無い）→ response.failed の順。
// OpenAI の SSE はイベントごとに「event: <type>」の行を付けて送る
function realCreditExhaustedSse(): Response {
  const body = realCreditExhausted.streamed_data
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

describe("本番の形の残高切れ（実物の SSE。error イベントの後に response.failed）", () => {
  it("createAI の経路で作ったメッセージは残高切れと判定する", async () => {
    const { message, calls } = await callOpenAI(realCreditExhaustedSse);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      kind: "run",
      model: "openai/gpt-6-sol",
      options: { openaiEndpoint: "/v1/responses" },
    });
    expect(message.stopReason).toBe("error");
    expect(message.api).toBe("openai-responses");
    expect(upstreamStatus(message)).toBeUndefined();
    // response.failed の error（code だけで message は無い）を pi-ai が「<code>: <message>」にした文
    expect(message.errorMessage).toBe("credit_balance_exhausted: no message");
    expect(isProviderQuotaExhausted(message)).toBe(true);
  });

  it("guardProvider の onResult に渡るメッセージも残高切れと判定する（タスクの経路）", async () => {
    const { binding } = fakeAI(realCreditExhaustedSse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    // onResult は上流の結果を読み終えた後に呼ばれる（out.result() の解決より後になりうる）ので、呼ばれるのを待つ
    let resolveSeen: (m: AssistantMessage) => void = () => {};
    const seen = new Promise<AssistantMessage>((r) => {
      resolveSeen = r;
    });
    const provider = guardProvider(
      access.provider,
      async () => ({ maxTokens: 100, metadata: {} }),
      {
        onResult: (m) => resolveSeen(m),
      },
    );
    const message = await provider
      .streamSimple(access.model(OPENAI), context(), { maxTokens: 100 })
      .result();
    expect(message.stopReason).toBe("error");
    expect(isProviderQuotaExhausted(await seen)).toBe(true);
  });

  it("runModelStep（consult の経路）は quotaExhausted を立て、上流は 1 回しか呼ばない", async () => {
    const { binding, calls } = fakeAI(realCreditExhaustedSse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const price = modelInfo(OPENAI)?.price;
    if (!price) throw new Error("no price");
    const step = await runModelStep({
      provider: guardProvider(access.provider, async () => ({ maxTokens: 100, metadata: {} })),
      model: access.model(OPENAI),
      price,
      messages: [{ role: "user", content: "question" }],
      maxTokens: 100,
      metadata: {},
      now: 1,
    });
    expect(calls).toHaveLength(1);
    expect(step).toMatchObject({ kind: "error", quotaExhausted: true, costUsd: 0 });
  });
});

describe("runModelStep（consult とレビューの 1 歩）: 残高切れ", () => {
  it("quotaExhausted を立てて返し、上流は 1 回しか呼ばない（再試行しない）。usage が 0 なら費用 0", async () => {
    const { binding, calls } = fakeAI(() => failedSse("insufficient_quota", "quota"));
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const price = modelInfo(OPENAI)?.price;
    if (!price) throw new Error("no price");
    const step = await runModelStep({
      provider: access.provider,
      model: access.model(OPENAI),
      price,
      messages: [{ role: "user", content: "question" }],
      maxTokens: 100,
      metadata: {},
      now: 1,
    });
    expect(calls).toHaveLength(1);
    expect(step).toMatchObject({
      kind: "error",
      quotaExhausted: true,
      rejected: false,
      reported: false,
      costUsd: 0,
    });
  });

  it("別のコードの response.failed は quotaExhausted が偽", async () => {
    const { binding } = fakeAI(() => failedSse("server_error", "boom"));
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const price = modelInfo(OPENAI)?.price;
    if (!price) throw new Error("no price");
    const step = await runModelStep({
      provider: guardProvider(access.provider, async () => ({ maxTokens: 100, metadata: {} })),
      model: access.model(OPENAI),
      price,
      messages: [{ role: "user", content: "question" }],
      maxTokens: 100,
      metadata: {},
      now: 1,
    });
    expect(step).toMatchObject({ kind: "error", quotaExhausted: false });
  });
});

describe("/run のストリームが途中で切れて再開したとき（agents 0.35.0 の resume）", () => {
  it("error イベントの直後で切れ、再開（binding.fetch の resume）で error → response.failed が来ても残高切れと判定する", async () => {
    const events = realCreditExhausted.streamed_data as { type: string }[];
    const enc = new TextEncoder();
    const blockOf = (e: unknown) =>
      enc.encode(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
    const fetched: string[] = [];
    let sent = 0;
    const binding = {
      run: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            // response.created・response.in_progress・error を 1 つずつ送ったところで接続が切れる
            // （start で error すると、読まれる前のチャンクも捨てられるので pull で 1 つずつ渡す）
            pull(controller) {
              const next = events.slice(0, 3)[sent++];
              if (next === undefined) controller.error(new Error("connection dropped"));
              else controller.enqueue(blockOf(next));
            },
          }),
          { headers: { "content-type": "text/event-stream", "cf-aig-run-id": "run-1" } },
        ),
      fetch: async (url: string) => {
        fetched.push(url);
        // 渡し終えたイベントの数（保留した error は渡していない）から続きを返す
        const from = Number(new URL(url).searchParams.get("from"));
        const rest = events.slice(from);
        return new Response(new Blob(rest.map(blockOf)).stream(), {
          headers: { "content-type": "text/event-stream" },
        });
      },
      aiGatewayLogId: null,
    };
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const message = await access.provider
      .streamSimple(access.model(OPENAI), context(), { maxTokens: 100 })
      .result();
    expect(fetched).toEqual([
      "https://workers-binding.ai/ai-gateway/gateways/gw-1/run/run-1/resume?from=2",
    ]);
    expect(message.errorMessage).toBe("credit_balance_exhausted: no message");
    expect(isProviderQuotaExhausted(message)).toBe(true);
  });
});

// G3（ADR-02 の PR-1）: OpenAI の成功の経路を、偽の binding の成功の SSE で確かめる（本番は呼ばない）。
// 思考（reasoning のアイテム）→ 道具の呼び出し → usage（キャッシュ込み）→ 費用が、/run の経路で今までどおりの形になる
describe("OpenAI の成功の経路（/run。偽の binding の成功の SSE）", () => {
  const usage = {
    input_tokens: 1_000,
    input_tokens_details: { cached_tokens: 400 },
    output_tokens: 50,
    output_tokens_details: { reasoning_tokens: 20 },
    total_tokens: 1_050,
  };
  const args = '{"summary":"done"}';
  const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "ENC-1" };
  const call = {
    type: "function_call",
    id: "fc_1",
    call_id: "call_1",
    name: "report_completion",
    arguments: args,
    status: "completed",
  };
  const successSse = () =>
    sse([
      { type: "response.created", response: { id: "resp_ok", status: "in_progress" } },
      { type: "response.output_item.added", output_index: 0, item: { ...reasoning } },
      { type: "response.output_item.done", output_index: 0, item: reasoning },
      {
        type: "response.output_item.added",
        output_index: 1,
        item: { ...call, arguments: "", status: "in_progress" },
      },
      {
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 1,
        delta: args,
      },
      {
        type: "response.function_call_arguments.done",
        item_id: "fc_1",
        output_index: 1,
        arguments: args,
      },
      { type: "response.output_item.done", output_index: 1, item: call },
      {
        type: "response.completed",
        response: { id: "resp_ok", status: "completed", usage },
      },
    ]);

  it("思考の署名・道具の呼び出し・usage・費用（カタログの単価）が今までどおりの形で返り、残高切れではない", async () => {
    const { binding, calls } = fakeAI(successSse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    let seen: AssistantMessage | undefined;
    const provider = guardProvider(
      access.provider,
      async () => ({ maxTokens: 500, metadata: {} }),
      {
        onResult: (m) => {
          seen = m;
        },
      },
    );
    const message = await provider
      .streamSimple(access.model(OPENAI), context(), { maxTokens: 500 })
      .result();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      kind: "run",
      model: OPENAI,
      options: { gateway: { id: "gw-1" }, openaiEndpoint: "/v1/responses" },
    });
    expect(message.stopReason).toBe("toolUse");
    expect(message.errorMessage).toBeUndefined();
    const thinking = message.content.find((c) => c.type === "thinking");
    expect(
      JSON.parse((thinking as { thinkingSignature?: string }).thinkingSignature ?? "{}"),
    ).toMatchObject({ type: "reasoning", encrypted_content: "ENC-1" });
    expect(message.content.find((c) => c.type === "toolCall")).toMatchObject({
      name: "report_completion",
      arguments: { summary: "done" },
    });
    expect(message.usage).toMatchObject({ input: 600, cacheRead: 400, output: 50, cacheWrite: 0 });
    const price = modelInfo(OPENAI)?.price;
    if (!price) throw new Error("no price");
    // Pi の cost.total（タスクの費用の出どころ）が、rovo の単価表での計算と一致する（gpt-6-sol: 2 / 10 / cacheRead 0.2）
    expect(message.usage.cost.total).toBeCloseTo((600 * 2 + 400 * 0.2 + 50 * 10) / 1e6, 12);
    expect(isProviderQuotaExhausted(message)).toBe(false);
    await expect.poll(() => seen?.stopReason).toBe("toolUse");
  });

  it("runModelStep（consult の経路）でも成功し、費用を返す", async () => {
    const { binding } = fakeAI(successSse);
    const access = createModelAccess({ AI: binding as never, AI_GATEWAY_ID: "gw-1" });
    const price = modelInfo(OPENAI)?.price;
    if (!price) throw new Error("no price");
    const step = await runModelStep({
      provider: guardProvider(access.provider, async () => ({ maxTokens: 500, metadata: {} })),
      model: access.model(OPENAI),
      price,
      messages: [{ role: "user", content: "question" }],
      maxTokens: 500,
      metadata: {},
      now: 1,
    });
    expect(step).toMatchObject({ kind: "ok" });
    expect((step as { costUsd?: number }).costUsd).toBeCloseTo(
      (600 * 2 + 400 * 0.2 + 50 * 10) / 1e6,
      12,
    );
  });
});
