/**
 * OpenAI Responses の SSE の補正（AI バインディングと pi-ai の間）。
 *
 * OpenAI は失敗したストリームで、response.failed の直前に error イベント（`{type:"error", error:{type, code}}`。
 * code が入れ子で、トップレベルの code / message は無い）を送る。pi-ai の processResponsesStream（1.3.0・1.8.0 とも） は error
 * イベントのトップレベルの code / message を読んで例外を投げるので、errorMessage は「Error Code undefined: undefined」になり、
 * その後の response.failed（終端のイベントで、error.code を持つ）まで読まない。残高切れ（credit_balance_exhausted /
 * insufficient_quota）の判定は response.failed の error.code で行うので、ここで error イベントを落として response.failed を読ませる。
 *
 * 落とすのは「直後（data のあるブロックで数えて）が error.code 付きの response.failed」の error イベントだけ。
 * 単独の error イベント・response.failed 以外が続く error イベントは、元のバイト列・元の順のまま流す。
 */

/** SSE のイベントの区切り（空行）。CRLF・LF・CR のどれでもよい */
const BOUNDARY = /\r\n\r\n|\n\n|\r\r/;

/** ブロックの data 行をつないで JSON として読む。data が無い・JSON でなければ undefined */
function parseBlock(block: string): Record<string, unknown> | undefined {
  const data: string[] = [];
  for (const line of block.split(/\r\n|\n|\r/)) {
    if (!line.startsWith("data:")) continue;
    data.push(line.slice(line.startsWith("data: ") ? 6 : 5));
  }
  if (data.length === 0) return undefined;
  try {
    const value: unknown = JSON.parse(data.join("\n"));
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** error.code（文字列）を持つ response.failed か */
function isFailedWithCode(event: Record<string, unknown>): boolean {
  if (event.type !== "response.failed") return false;
  const response = event.response as { error?: { code?: unknown } | null } | undefined;
  return typeof response?.error?.code === "string";
}

/** response.failed の直前の error イベントを落とす（それ以外のバイト列はそのまま流す） */
export function dropErrorBeforeResponseFailed(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  // 保留中の error イベント（区切りを含む元の文字列）。次の data のあるブロックで、落とすか流すかを決める
  let pending: string | null = null;

  const take = (controller: TransformStreamDefaultController<Uint8Array>) => {
    for (;;) {
      const m = BOUNDARY.exec(buffer);
      if (m === null) return;
      const end = m.index + m[0].length;
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end);
      const event = parseBlock(raw.slice(0, m.index));
      if (event === undefined) {
        // コメント（keepalive）など。保留中の error の判断には数えない
        controller.enqueue(encoder.encode(raw));
        continue;
      }
      if (pending !== null) {
        if (!isFailedWithCode(event)) controller.enqueue(encoder.encode(pending));
        pending = null;
      }
      if (event.type === "error") pending = raw;
      else controller.enqueue(encoder.encode(raw));
    }
  };

  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        take(controller);
      },
      flush(controller) {
        buffer += decoder.decode();
        take(controller);
        const rest = (pending ?? "") + buffer;
        if (rest !== "") controller.enqueue(encoder.encode(rest));
      },
    }),
  );
}

/**
 * OpenAI の Responses API を呼ぶ /run の要求か。agents 0.35.0 の createAI は、AI Gateway のカタログのモデルを
 * env.AI.run(<カタログの id>, input, { gateway, openaiEndpoint, returnRawResponse }) で送り、OpenAI の Responses は
 * openaiEndpoint が "/v1/responses"（agents の OPENAI_ENDPOINTS.responses）になる
 */
function isResponsesRun(options: unknown): boolean {
  if (typeof options !== "object" || options === null) return false;
  return (options as { openaiEndpoint?: unknown }).openaiEndpoint === "/v1/responses";
}

/**
 * /run のストリームが途中で切れたときの再開の要求か（agents の resumeUrl。binding.fetch で
 * `https://workers-binding.ai/ai-gateway/gateways/<id>/run/<run id>/resume?from=<n>` を GET する）
 */
function isRunResume(input: unknown): boolean {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input instanceof Request
          ? input.url
          : "";
  return /\/ai-gateway\/gateways\/[^/]+\/run\/[^/]+\/resume(\?|$)/.test(url);
}

function isEventStream(value: unknown): value is Response {
  return (
    value instanceof Response &&
    value.body !== null &&
    (value.headers.get("content-type") ?? "").includes("text/event-stream")
  );
}

/** SSE の応答の本文に dropErrorBeforeResponseFailed を掛ける（ステータスとヘッダー（cf-aig-run-id など）は保つ） */
function fixed(response: Response): Response {
  return new Response(dropErrorBeforeResponseFailed(response.body as ReadableStream), response);
}

/**
 * AI バインディングを包み、OpenAI の Responses の SSE に dropErrorBeforeResponseFailed を掛ける。
 * - run: openaiEndpoint が /v1/responses の要求の応答（agents 0.35.0 の /run の経路）
 * - fetch: /run の再開（resume）の応答。切れたところから続きを読むので、response.failed の直前の error が再開の側に来うる。
 *   落とす条件（直後が error.code 付きの response.failed）は Responses の SSE にしか当てはまらないので、形式を問わず掛ける
 * それ以外のプロパティ（aiGatewayLogId など）は元の binding から、その都度読む（this も元のオブジェクト）。
 */
export function withResponsesSseFix(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      if (key === "run") {
        return async (model: unknown, input: unknown, options?: unknown, ...rest: unknown[]) => {
          const response: unknown = await value.call(target, model, input, options, ...rest);
          return isResponsesRun(options) && isEventStream(response) ? fixed(response) : response;
        };
      }
      if (key === "fetch") {
        return async (input: unknown, ...rest: unknown[]) => {
          const response: unknown = await value.call(target, input, ...rest);
          return isRunResume(input) && isEventStream(response) ? fixed(response) : response;
        };
      }
      return value.bind(target);
    },
  });
}
