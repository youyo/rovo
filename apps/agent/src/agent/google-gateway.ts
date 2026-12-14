import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  createAssistantMessageEventStream,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type StreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { ALLOWED_MODEL_IDS, modelInfo, piModelSpecOf } from "@rovo/models";

/**
 * Gemini 4（決裁 04）を AI Gateway の provider-native（google-ai-studio）で呼ぶ薄い層。
 *
 * - 経路: agents 0.35.0 の createAI は google-generative-ai の api を通せない（dispatchOne が TypeError）。Unified API
 *   （env.AI.run の google/）は byok_only のゲートウェイで BYOK が効かない（7007）。compat（OpenAI 互換）は思考のトークンを落とす。
 *   そこで pi-ai の google-generative-ai の transport（@google/genai の SDK。fetch を外から渡せる）をそのまま使い、その fetch を
 *   AI バインディングの AI.gateway(<AI_GATEWAY_ID>).run({ provider: "google-ai-studio", endpoint, headers, query }) に向ける。
 *   鍵は AI Gateway の Provider Keys（google-ai-studio、alias default）にあり、Worker は持たない。
 *   agents 0.35.1 以降の createAI は Gemini の経路を持つが、rovo はこの層を使い続け、registry の Gemini もこの層のものだけにする（ADR-06）。
 * - 認証ヘッダー: pi の transport は apiKey が無いと投げるので仮の値を渡し、SDK が付ける x-goog-api-key などは fetch で必ず落とす
 *   （送るのは content-type と cf-aig-metadata だけ。許可リスト）。残すと Gateway が保存した鍵を差し込まない。
 * - 送り先は AI Studio の host の、このモデルの generateContent / streamGenerateContent（?alt=sse）だけ。それ以外は送らずに失敗する。
 * - guard: この層は createModelAccess が返す Provider の中にあり、AgentDO（Pi の Harness・consult・レビュー）は必ず
 *   guardProvider で包んでから使う（呼び出し前の予算の検査・出力上限・metadata）。metadata は pi の Google の transport が
 *   読まないので、ここで cf-aig-metadata に載せる（gateway の費用の照合の taskId・caller）。
 * - 思考: Gemini 4 は思考を止められない（thinkingLevelMap の off が null）。reasoning を渡さない呼び出し（思考オフ・stream の側）は、
 *   pi が off を受け付ける最小のレベル（low）に寄せる。
 * - 再試行しない（maxRetries 0）。費用が掛かる再試行は Pi の Harness の判断に任せる。
 * - 上流の HTTP ステータスは cloudflare-error の diagnostic に載せる（upstreamStatus / isRequestRejection が読む）。
 */

export const GOOGLE_API = "google-generative-ai";
/** AI Gateway の provider-native の provider（BYOK の Provider Keys の provider と同じ名前） */
export const GOOGLE_GATEWAY_PROVIDER = "google-ai-studio";
/** pi の transport に渡す仮の鍵。本物の鍵は AI Gateway が持つ。fetch で必ず落とす */
const HELD_KEY = "held-by-ai-gateway";
/** Model.provider（Pi の registry では createAI の provider と同じ cloudflare に載せる） */
const PI_PROVIDER = "cloudflare";
const GOOGLE_ORIGIN = "https://generativelanguage.googleapis.com";
const GOOGLE_API_VERSION = "v1beta";

/** 呼び出し 1 回の、gateway に送る条件。 */
export interface GoogleCallTarget {
  /** Google の id（"gemini-4-hydrogen"）。この id の generateContent だけを送る */
  wireModelId: string;
  /** cf-aig-metadata に載せる値（スカラーだけ） */
  metadata: Record<string, unknown> | undefined;
  /** 上流の HTTP ステータスを受け取る（diagnostic に載せる） */
  onStatus?: (status: number) => void;
}

type GatewayRunner = Pick<AiGateway, "run">;

/** スカラーだけ（Gateway は入れ子の metadata を受け付けない）。空なら undefined。 */
function scalarMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, string | number | boolean | null> | undefined {
  if (!metadata) return undefined;
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(metadata)) {
    if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function urlOf(input: RequestInfo | URL): URL {
  if (typeof input === "string") return new URL(input);
  if (input instanceof URL) return input;
  return new URL(input.url);
}

/**
 * @google/genai の SDK に渡す fetch。SDK の URL と body を AI.gateway(id).run の provider-native の呼び出しに組み直す。
 * 送るヘッダーは content-type と cf-aig-metadata だけ（SDK の x-goog-api-key・x-goog-api-client・user-agent は落とす）。
 */
export function googleGatewayFetch(gateway: GatewayRunner, target: GoogleCallTarget): typeof fetch {
  const escaped = target.wireModelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const path = new RegExp(
    `^/${GOOGLE_API_VERSION}/models/${escaped}:(generateContent|streamGenerateContent)$`,
  );
  const metadata = scalarMetadata(target.metadata);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const pathname = url.pathname.replace(/\/{2,}/g, "/");
    const method = path.exec(pathname)?.[1];
    if (url.origin !== GOOGLE_ORIGIN || method === undefined) {
      throw new Error("rovo: refused to send a Gemini request to an unexpected URL");
    }
    if (url.search !== "" && !(method === "streamGenerateContent" && url.search === "?alt=sse")) {
      throw new Error("rovo: refused to send a Gemini request with unexpected query parameters");
    }
    const raw = init?.body;
    if (typeof raw !== "string") {
      throw new Error("rovo: the Gemini request body is not JSON text");
    }
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (metadata !== undefined) headers["cf-aig-metadata"] = JSON.stringify(metadata);
    const response = await gateway.run(
      {
        provider: GOOGLE_GATEWAY_PROVIDER,
        endpoint: `${pathname.slice(1)}${url.search}`,
        headers,
        query: JSON.parse(raw) as unknown,
      },
      init?.signal ? { signal: init.signal } : undefined,
    );
    target.onStatus?.(response.status);
    return response;
  }) as typeof fetch;
}

/** 許可リストの Gemini から Pi の Model を組む。cost は modelInfo の price から作る（単価の出典を 1 つにする）。 */
export function googleModel(rovoModelId: string): Model<Api> {
  const info = modelInfo(rovoModelId);
  const spec = piModelSpecOf(rovoModelId);
  if (!info || !spec || info.api !== GOOGLE_API) {
    throw new TypeError(`"${rovoModelId}" is not an allowed Gemini model`);
  }
  const p = info.price;
  return {
    id: rovoModelId,
    name: spec.name,
    api: GOOGLE_API,
    provider: PI_PROVIDER,
    baseUrl: spec.baseUrl,
    reasoning: info.reasoning,
    input: [...spec.input],
    cost: {
      input: p.inputPerMTok,
      output: p.outputPerMTok,
      cacheRead: p.cacheReadPerMTok,
      cacheWrite: p.cacheWritePerMTok,
      ...(p.tiers.length > 0
        ? {
            tiers: p.tiers.map((t) => ({
              inputTokensAbove: t.inputTokensAbove,
              input: t.inputPerMTok,
              output: t.outputPerMTok,
              cacheRead: t.cacheReadPerMTok,
              cacheWrite: t.cacheWritePerMTok,
            })),
          }
        : {}),
    },
    contextWindow: info.contextWindow,
    maxTokens: spec.maxTokens,
    thinkingLevelMap: { ...info.thinkingLevelMap },
  } as unknown as Model<Api>;
}

/** 許可リストにあり、単価の分かる Gemini（Pi の registry に載せる）。 */
export function googleModels(): Model<Api>[] {
  return ALLOWED_MODEL_IDS.filter((id) => modelInfo(id)?.api === GOOGLE_API).map(googleModel);
}

function errorMessage(model: Model<Api>, text: string): AssistantMessage {
  return {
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
    stopReason: "error",
    errorMessage: text,
    timestamp: Date.now(),
  };
}

function failed(model: Model<Api>, text: string): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const message = errorMessage(model, text);
  out.push({ type: "error", reason: "error", error: message });
  out.end(message);
  return out;
}

/** 上流の非 2xx を、agents の経路と同じ cloudflare-error の diagnostic（details.status）にして失敗の message に載せる。 */
function withStatusDiagnostic(
  inner: AssistantMessageEventStream,
  status: () => number | undefined,
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const mark = (message: AssistantMessage) => {
    const s = status();
    if (message.stopReason !== "error" || s === undefined || (s >= 200 && s < 300)) return;
    if (message.diagnostics?.some((d) => d.type === "cloudflare-error")) return;
    message.diagnostics = [
      ...(message.diagnostics ?? []),
      { type: "cloudflare-error", details: { status: s }, timestamp: Date.now() },
    ];
  };
  void (async () => {
    try {
      for await (const event of inner) {
        if (event.type === "error") mark(event.error);
        out.push(event);
      }
      const result = await inner.result();
      mark(result);
      out.end(result);
    } catch (e) {
      const message = errorMessage(
        { api: GOOGLE_API, provider: PI_PROVIDER, id: "unknown" } as Model<Api>,
        `rovo: ${e instanceof Error ? e.message : String(e)}`,
      );
      out.push({ type: "error", reason: "error", error: message });
      out.end(message);
    }
  })();
  return out;
}

type GoogleStreamOptions = StreamOptions & {
  thinking?: { enabled: boolean; level?: string; budgetTokens?: number };
};

/** Gemini の stream / streamSimple（AI.gateway(id).run の google-ai-studio に送る）。 */
function createGoogleStreams(env: { AI: Ai; AI_GATEWAY_ID?: string }): {
  stream: (
    model: Model<Api>,
    context: TranscriptContext,
    options?: StreamOptions,
  ) => AssistantMessageEventStream;
  streamSimple: (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ) => AssistantMessageEventStream;
} {
  const api = googleGenerativeAIApi();
  const call = <O extends StreamOptions>(
    model: Model<Api>,
    context: TranscriptContext,
    options: O | undefined,
    simple: boolean,
  ): AssistantMessageEventStream => {
    const spec = piModelSpecOf(model.id);
    if (spec === undefined || model.api !== GOOGLE_API) {
      return failed(model, `rovo: "${model.id}" is not an allowed Gemini model`);
    }
    const gatewayId = env.AI_GATEWAY_ID;
    if (!gatewayId) {
      return failed(model, "rovo: AI_GATEWAY_ID is not configured; Gemini needs the gateway's key");
    }
    let lastStatus: number | undefined;
    const fetch = googleGatewayFetch(env.AI.gateway(gatewayId), {
      wireModelId: spec.wireId,
      metadata: options?.metadata,
      onStatus: (s) => {
        lastStatus = s;
      },
    });
    const original = options?.onPayload;
    const thinking = (options as GoogleStreamOptions | undefined)?.thinking;
    const opts = {
      ...options,
      apiKey: HELD_KEY,
      fetch,
      maxRetries: 0,
      // 呼び出し側（guard の出力上限）の補正のあとに、SDK に渡すモデルの id を Google の id にする（URL が models/<id> になる）
      onPayload: async (payload: unknown, m: Model<Api>) => {
        const replaced = await original?.(payload, m);
        const p = (replaced === undefined ? payload : replaced) as Record<string, unknown>;
        return { ...p, model: spec.wireId };
      },
      // stream の側で思考の指定が無ければ「オフ」を渡す（pi が受け付ける最小のレベル low に寄せる）
      ...(!simple && thinking === undefined ? { thinking: { enabled: false } } : {}),
    } as O;
    const inner = simple
      ? api.streamSimple(model, context, opts as SimpleStreamOptions)
      : api.stream(model, context, opts);
    return withStatusDiagnostic(inner, () => lastStatus);
  };
  return {
    stream: (model, context, options) => call(model, context, options, false),
    streamSimple: (model, context, options) => call(model, context, options, true),
  };
}

/**
 * createAI の provider に Gemini を足した Provider。registry（getModels・getAllModels）に Gemini を載せ、api が
 * google-generative-ai のモデルだけ createGoogleStreams に振り分ける。それ以外は元の provider のまま。
 *
 * agents 0.35.1 以降の createAI は、registry に google/gemini-* を自前で載せる（許可リストに無いものや、inputLimits つきの
 * 別の定義を含む）。pi-ai の Models.getModel は最初の一致を返すので、元の一覧から google-generative-ai のモデルと rovo の
 * Gemini と同じ id を除いてから rovo の分を足す（ADR-06。registry から引ける Gemini は rovo が組んだものだけにする）。
 */
export function withGoogle(inner: Provider, env: { AI: Ai; AI_GATEWAY_ID?: string }): Provider {
  const google = createGoogleStreams(env);
  const models = googleModels();
  const ownIds = new Set(models.map((m) => m.id));
  /** 元の一覧の配列（参照）が変わらない間は、除いた結果を使い回す（getModels は Models.getModel のたびに呼ばれる） */
  const merged = <M extends { id: string; api: string }>(): ((list: readonly M[]) => M[]) => {
    let source: readonly M[] | undefined;
    let result: M[] = [];
    return (list) => {
      if (list !== source) {
        source = list;
        result = [
          ...list.filter((m) => m.api !== GOOGLE_API && !ownIds.has(m.id)),
          ...(models as unknown as M[]),
        ];
      }
      return result;
    };
  };
  const chat = merged<Model<Api>>();
  const every = merged<ReturnType<NonNullable<Provider["getAllModels"]>>[number]>();
  return new Proxy(inner, {
    get(target, key) {
      if (key === "stream") {
        return (model: Model<Api>, context: TranscriptContext, options?: StreamOptions) =>
          model.api === GOOGLE_API
            ? google.stream(model, context, options)
            : target.stream(model, context, options as never);
      }
      if (key === "streamSimple") {
        return (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
          model.api === GOOGLE_API
            ? google.streamSimple(model, context, options)
            : target.streamSimple(model, context, options);
      }
      if (key === "getModels") return () => chat(target.getModels());
      if (key === "getAllModels") {
        const all = target.getAllModels?.bind(target);
        return all ? () => every(all()) : undefined;
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
