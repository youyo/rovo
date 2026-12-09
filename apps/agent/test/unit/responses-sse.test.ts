import { describe, expect, it } from "vitest";
import { dropErrorBeforeResponseFailed, withResponsesSseFix } from "../../src/agent/responses-sse";
import realCreditExhausted from "./fixtures/openai-credit-balance-exhausted.json";

// OpenAI Responses の SSE で、response.failed の直前に来る error イベント（error.code が入れ子で、pi-ai は
// 「Error Code undefined: undefined」にしてしまい response.failed まで読まない）を落とす変換。
// 落とすのは「直後が error.code 付きの response.failed」のときだけ。それ以外は元のバイト列のまま流す。

const enc = new TextEncoder();

/** 文字列を size バイトずつのチャンクで流す（本番のチャンクの切れ目は任意の位置） */
function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = enc.encode(text);
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(i, i + size));
      i += size;
    },
  });
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

function block(event: { type: string }, eol = "\n"): string {
  return `event: ${event.type}${eol}data: ${JSON.stringify(event)}${eol}${eol}`;
}

const realEvents = realCreditExhausted.streamed_data;
const created = realEvents[0] as { type: string };
const inProgress = realEvents[1] as { type: string };
const errorEvent = realEvents[2] as { type: string };
const failed = realEvents[3] as { type: string };

describe("dropErrorBeforeResponseFailed", () => {
  for (const eol of ["\n", "\r\n"]) {
    for (const size of [1, 3, 7, 64, 100_000]) {
      it(`実物の並び（${JSON.stringify(eol)}・${size} バイトずつ）は error イベントだけ落ちる`, async () => {
        const input = [created, inProgress, errorEvent, failed].map((e) => block(e, eol)).join("");
        const expected = [created, inProgress, failed].map((e) => block(e, eol)).join("");
        expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, size)))).toBe(expected);
      });
    }
  }

  it("単独の error イベント（後に response.failed が無い）はそのまま流す", async () => {
    const lone = { type: "error", code: "insufficient_quota", message: "quota" };
    const input = block(created) + block(lone);
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 5)))).toBe(input);
  });

  it("error の後が response.failed 以外なら、error を元の順で流す", async () => {
    const input = block(errorEvent) + block(inProgress) + block(failed);
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 4)))).toBe(input);
  });

  it("後の response.failed に error.code が無ければ、error イベントを残す", async () => {
    const noCode = {
      type: "response.failed",
      response: { id: "r", status: "failed", error: null },
    };
    const input = block(errorEvent) + block(noCode);
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 9)))).toBe(input);
  });

  it("data の無いブロック（コメントの keepalive）は、保留中の error の判断に影響しない", async () => {
    const input = `${block(errorEvent)}: keepalive\n\n${block(failed)}`;
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 6)))).toBe(
      `: keepalive\n\n${block(failed)}`,
    );
  });

  it("末尾の区切りの無い残りと、末尾で保留中の error も落とさずに流す", async () => {
    const input = `${block(created)}${block(errorEvent)}data: {"type":"x"}`;
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 2)))).toBe(input);
  });

  it("マルチバイトの文字がチャンクの境目で切れても壊さない", async () => {
    const text = { type: "response.output_text.delta", delta: "残高切れ" };
    const input = block(text) + block(failed);
    expect(await readAll(dropErrorBeforeResponseFailed(chunked(input, 1)))).toBe(input);
  });
});

describe("withResponsesSseFix（AI バインディングを包む。agents 0.35.0 の /run の経路）", () => {
  function fakeBinding(response: () => Response) {
    const seen: { model?: unknown; input?: unknown; url?: unknown }[] = [];
    const target = {
      aiGatewayLogId: "log-1" as string | null,
      async run(model: string, input: unknown, _options?: unknown) {
        // 本物の binding は this が違うと失敗する。元のオブジェクトで呼ばれているかを確かめる
        if (this !== target) throw new TypeError("Illegal invocation");
        seen.push({ model, input });
        return response();
      },
      async fetch(url: string, _init?: unknown) {
        if (this !== target) throw new TypeError("Illegal invocation");
        seen.push({ url });
        return response();
      },
    };
    return { target, seen };
  }
  const sseOf = (events: { type: string }[]) =>
    new Response(events.map((e) => block(e)).join(""), {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "cf-aig-log-id": "log-2",
        "cf-aig-run-id": "run-1",
      },
    });
  const runOptions = (openaiEndpoint?: string) => ({
    gateway: { id: "gw" },
    returnRawResponse: true,
    ...(openaiEndpoint !== undefined ? { openaiEndpoint } : {}),
  });
  const RESUME = "https://workers-binding.ai/ai-gateway/gateways/gw/run/run-1/resume?from=2";

  it("openaiEndpoint が /v1/responses の run の SSE だけ変換する。status とヘッダーは保つ", async () => {
    const { target, seen } = fakeBinding(() => sseOf([created, errorEvent, failed]));
    const ai = withResponsesSseFix(target as never) as unknown as typeof target;
    const res = (await ai.run(
      "openai/gpt-6-sol",
      { input: [] },
      runOptions("/v1/responses"),
    )) as Response;
    expect(res.status).toBe(200);
    expect(res.headers.get("cf-aig-log-id")).toBe("log-2");
    expect(res.headers.get("cf-aig-run-id")).toBe("run-1");
    expect(await res.text()).toBe(block(created) + block(failed));
    expect(seen).toEqual([{ model: "openai/gpt-6-sol", input: { input: [] } }]);
  });

  it("Responses 以外（Anthropic の /v1/messages・chat completions・Workers AI）と JSON の応答は触らない", async () => {
    const raw = [created, errorEvent, failed].map((e) => block(e)).join("");
    const { target } = fakeBinding(() => sseOf([created, errorEvent, failed]));
    const ai = withResponsesSseFix(target as never) as unknown as typeof target;
    for (const [model, endpoint] of [
      ["anthropic/claude-sonnet-5.5", "/v1/messages"],
      ["openai/gpt-6-sol", "/v1/chat/completions"],
      ["@cf/openai/gpt-oss-120b", undefined],
    ] as const) {
      const res = (await ai.run(model, {}, runOptions(endpoint))) as Response;
      expect(await res.text(), model).toBe(raw);
    }
    const json = fakeBinding(
      () =>
        new Response('{"error":{"code":"insufficient_quota"}}', {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
    );
    const wrapped = withResponsesSseFix(json.target as never) as unknown as typeof json.target;
    const res = (await wrapped.run(
      "openai/gpt-6-sol",
      {},
      runOptions("/v1/responses"),
    )) as Response;
    expect(res.status).toBe(429);
    expect(await res.text()).toBe('{"error":{"code":"insufficient_quota"}}');
  });

  it("/run の再開（resume）の SSE も変換する。それ以外の fetch は触らない", async () => {
    const raw = [errorEvent, failed].map((e) => block(e)).join("");
    const { target, seen } = fakeBinding(() => sseOf([errorEvent, failed]));
    const ai = withResponsesSseFix(target as never) as unknown as typeof target;
    expect(await (await ai.fetch(RESUME)).text()).toBe(block(failed));
    const other = "https://workers-binding.ai/ai-gateway/gateways/gw/openai/v1/responses";
    expect(await (await ai.fetch(other)).text()).toBe(raw);
    expect(seen).toEqual([{ url: RESUME }, { url: other }]);
  });

  it("aiGatewayLogId などのプロパティは元の binding から、呼んだ後の値を読む", async () => {
    const { target } = fakeBinding(() => new Response("ok"));
    const ai = withResponsesSseFix(target as never) as unknown as typeof target;
    expect(await (await ai.run("@cf/x", { a: 1 })).text()).toBe("ok");
    target.aiGatewayLogId = "log-3";
    expect(ai.aiGatewayLogId).toBe("log-3");
  });
});
